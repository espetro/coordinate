// Provider interface: the vendor-neutral surface coordinate exposes for
// external task providers (Vercel Board, GitHub Issues, Linear, and others).
//
// The core knows nothing about any vendor. A provider is a child process that
// speaks newline-delimited JSON over stdin/stdout, and coordinate asks it for
// work, renews the claims it holds, and settles them when the local jobs end.
//
// Why a child process and not a library import: coordinate ships as a
// scriptc-compiled static binary with no Node runtime and no global fetch, so
// a Node-only SDK cannot be linked into it. Spawning the adapter is the same
// shape as the ACP lane (src/acp.ts): a piped child, ndjson over its stdio.
// The adapter is where the vendor's SDK lives, and it is version-pinned
// there.
//
// The wire protocol is one JSON object per line, in both directions:
//
//   core -> adapter:  {"v":1,"id":7,"method":"claimReady","params":{...}}
//   adapter -> core:  {"v":1,"id":7,"result":{...}}
//                    {"v":1,"id":7,"error":{"code":"claim_lost","claimLost":true,...}}
//
// `id` matches a request to its answer, so several calls can be in flight.

import * as cp from "node:child_process";

// What a provider is: an id, a command to run, and the config it needs.
export interface ProviderSpec {
  /** Provider id, e.g. "vercel-board". */
  id: string;
  /** The command that starts the adapter, e.g. ["node", "/path/to/adapter.mjs"]. */
  command: string[];
  /** Environment for the adapter process. */
  env: Record<string, string>;
  /** Provider-specific config, opaque to the core. */
  config: Record<string, unknown>;
}

// The claim a provider hands out. The epoch and token are the fence: a write
// that carries a stale pair is refused, so a holder whose lease ran out cannot
// report on work another holder took.
export interface ProviderClaim {
  epoch: number;
  token: string;
  until: string;
}

// A unit of work a provider offers.
export interface ProviderTask {
  id: string;
  state: string;
  epoch: number;
  owner: string | null;
  needs: string[];
  claimUntil: string | null;
  result: string | null;
  reason: string | null;
  labels: Record<string, string>;
  text: string;
}

// A claimed task and the claim that owns it.
export interface ClaimedTask {
  task: ProviderTask;
  claim: ProviderClaim;
}

// The methods a provider answers.
export type ProviderMethod = "claimReady" | "renew" | "release" | "complete" | "fail" | "list";

// One request on the wire.
export interface WireRequest {
  v: 1;
  id: number;
  method: ProviderMethod;
  params: Record<string, unknown>;
}

// One answer on the wire.
export interface WireResponse {
  v: 1;
  id: number;
  result?: unknown;
  error?: WireError;
}

// A failure the adapter reports. `claimLost` is the fence signal: the claim is
// over, so the holder must stop.
export interface WireError {
  code: string;
  message: string;
  claimLost: boolean;
  status?: number;
}

// The error a provider call raises in the core.
export class ProviderError extends Error {
  public readonly code: string;
  public readonly claimLost: boolean;
  public readonly status: number | null;

  constructor(code: string, message: string, claimLost: boolean, status: number | null) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.claimLost = claimLost;
    this.status = status;
  }
}

// True when the error is a lost claim, whatever raised it.
export function isClaimLost(e: unknown): boolean {
  return e instanceof ProviderError && e.claimLost;
}

// How long one provider call may take before the core gives up on it. A
// provider that hangs must not stall the daemon, so the call is bounded and
// the failure is treated like any other unreachable provider.
export const PROVIDER_TIMEOUT_MS = 30000;

// A live provider call, waiting for its answer.
interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// The client: one adapter process, several calls in flight, answers matched by
// id.
export class ProviderClient {
  private readonly spec: ProviderSpec;
  private readonly timeoutMs: number;
  private proc: cp.ChildProcess | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private closed = false;

  constructor(spec: ProviderSpec, timeoutMs: number = PROVIDER_TIMEOUT_MS) {
    this.spec = spec;
    this.timeoutMs = timeoutMs;
  }

  public get id(): string {
    return this.spec.id;
  }

  public get started(): boolean {
    return this.proc !== null;
  }

  // Start the adapter process. The spawn is lazy: a provider that is never
  // used costs nothing.
  public start(): void {
    if (this.proc !== null) {
      return;
    }
    const cmd = this.spec.command;
    if (cmd.length === 0) {
      throw new ProviderError("no_command", "the provider has no command to run", false, null);
    }
    const env: Record<string, string> = {};
    for (const k of Object.keys(process.env)) {
      const v = process.env[k];
      if (v !== undefined) {
        env[k] = v;
      }
    }
    for (const k of Object.keys(this.spec.env)) {
      env[k] = this.spec.env[k];
    }
    // The stdio literal form stays as one literal: scriptc lowers each form
    // separately, so a shared options record does not compile (src/acp.ts
    // keeps its two spawn forms apart for the same reason).
    const proc = cp.spawn(cmd[0], cmd.slice(1), {
      stdio: ["pipe", "pipe", "inherit"],
      env: env,
    });
    this.proc = proc;
    const stdout = proc.stdout;
    if (stdout !== null && stdout !== undefined) {
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        this.buffer += chunk;
        this.drain();
      });
    }
    proc.on("error", (e: Error) => {
      this.failAll(new ProviderError("spawn_failed", "the provider process failed to start: " + e.message, false, null));
    });
    proc.on("exit", (code: number | null) => {
      this.failAll(new ProviderError("exited", "the provider process exited (code " + String(code) + ")", false, null));
      this.proc = null;
    });
  }

  // Read the answers the adapter sent, one line at a time.
  private drain(): void {
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "") {
        continue;
      }
      let resp: WireResponse;
      try {
        resp = JSON.parse(trimmed) as WireResponse;
      } catch {
        // A line that is not JSON is noise on the adapter's stdout. Skipping
        // it is better than failing every call in flight.
        continue;
      }
      const pending = this.pending.get(resp.id);
      if (pending === undefined) {
        continue;
      }
      this.pending.delete(resp.id);
      clearTimeout(pending.timer);
      if (resp.error !== undefined && resp.error !== null) {
        const err = resp.error;
        pending.reject(new ProviderError(err.code, err.message, err.claimLost === true, err.status ?? null));
      } else {
        pending.resolve(resp.result);
      }
    }
  }

  // Fail every call in flight: the provider is gone, so none of them will be
  // answered.
  private failAll(err: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  // One call to the provider.
  public async call(method: ProviderMethod, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      throw new ProviderError("closed", "the provider client is closed", false, null);
    }
    if (this.proc === null) {
      this.start();
    }
    const proc = this.proc;
    if (proc === null) {
      throw new ProviderError("not_started", "the provider process is not running", false, null);
    }
    const id = ++this.nextId;
    const req: WireRequest = { v: 1, id: id, method: method, params: params };
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProviderError("timeout", "the provider call timed out after " + String(this.timeoutMs) + "ms", false, null));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      const stdin = proc.stdin;
      if (stdin === null || stdin === undefined) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new ProviderError("no_stdin", "the provider process has no stdin", false, null));
        return;
      }
      stdin.on("error", (e: Error) => {
        this.failAll(new ProviderError("write_failed", "the provider write failed: " + e.message, false, null));
      });
      stdin.write(JSON.stringify(req) + "\n");
    });
  }

  // Claim the oldest ready task in a channel. Null when the provider has
  // none, which is the normal case.
  public async claimReady(channel: string, labels: Record<string, string>, leaseS: number, waitS: number): Promise<ClaimedTask | null> {
    const params: Record<string, unknown> = { channel: channel };
    if (Object.keys(labels).length > 0) {
      params["label"] = labels;
    }
    if (leaseS > 0) {
      params["lease"] = leaseS;
    }
    if (waitS > 0) {
      params["wait"] = waitS;
    }
    const raw = await this.call("claimReady", params);
    if (typeof raw !== "object" || raw === null) {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const task = parseTask(obj["task"]);
    const claim = parseClaim(obj["claim"]);
    if (task === null || claim === null) {
      return null;
    }
    return { task: task, claim: claim };
  }

  // Extend a claim's lease. The new end comes back as an ISO timestamp.
  public async renew(taskId: string, claim: ProviderClaim, leaseS: number): Promise<string> {
    const params: Record<string, unknown> = { taskId: taskId, claim: claim };
    if (leaseS > 0) {
      params["lease"] = leaseS;
    }
    const raw = await this.call("renew", params);
    if (typeof raw === "string" && raw !== "") {
      return raw;
    }
    return claim.until;
  }

  // Give the task back, ready again.
  public async release(taskId: string, claim: ProviderClaim): Promise<void> {
    await this.call("release", { taskId: taskId, claim: claim });
  }

  // The task is done.
  public async complete(taskId: string, claim: ProviderClaim, result: string): Promise<void> {
    await this.call("complete", { taskId: taskId, claim: claim, result: result });
  }

  // The task gave up, with why.
  public async fail(taskId: string, claim: ProviderClaim, reason: string): Promise<void> {
    await this.call("fail", { taskId: taskId, claim: claim, reason: reason });
  }

  // The tasks a channel holds.
  public async list(channel: string, state: string, limit: number): Promise<ProviderTask[]> {
    const params: Record<string, unknown> = { channel: channel, limit: limit };
    if (state !== "") {
      params["state"] = state;
    }
    const raw = await this.call("list", params);
    if (!Array.isArray(raw)) {
      return [];
    }
    const out: ProviderTask[] = [];
    for (const item of raw) {
      const task = parseTask(item);
      if (task !== null) {
        out.push(task);
      }
    }
    return out;
  }

  // Stop the adapter process.
  public async close(): Promise<void> {
    this.closed = true;
    this.failAll(new ProviderError("closed", "the provider client is closed", false, null));
    const proc = this.proc;
    if (proc === null) {
      return;
    }
    this.proc = null;
    proc.kill("SIGTERM");
  }
}

// Read a task the provider sent. A task that does not carry an id is not a
// task and is skipped.
export function parseTask(raw: unknown): ProviderTask | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = obj["id"];
  if (typeof id !== "string" && typeof id !== "number") {
    return null;
  }
  const labels: Record<string, string> = {};
  const rawLabels = obj["labels"];
  if (typeof rawLabels === "object" && rawLabels !== null) {
    for (const k of Object.keys(rawLabels as Record<string, unknown>)) {
      const v = (rawLabels as Record<string, unknown>)[k];
      labels[k] = typeof v === "string" ? v : String(v);
    }
  }
  const rawNeeds = obj["needs"];
  const needs: string[] = Array.isArray(rawNeeds) ? (rawNeeds as unknown[]).map((n: unknown) => String(n)) : [];
  return {
    id: String(id),
    state: typeof obj["state"] === "string" ? obj["state"] : "unknown",
    epoch: typeof obj["epoch"] === "number" ? obj["epoch"] : 0,
    owner: typeof obj["owner"] === "string" ? obj["owner"] : null,
    needs: needs,
    claimUntil: typeof obj["claimUntil"] === "string" ? obj["claimUntil"] : null,
    result: typeof obj["result"] === "string" ? obj["result"] : null,
    reason: typeof obj["reason"] === "string" ? obj["reason"] : null,
    labels: labels,
    text: typeof obj["text"] === "string" ? obj["text"] : "",
  };
}

// Read a claim the provider sent.
export function parseClaim(raw: unknown): ProviderClaim | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const epoch = obj["epoch"];
  const token = obj["token"];
  const until = obj["until"];
  if (typeof epoch !== "number" || typeof token !== "string" || typeof until !== "string") {
    return null;
  }
  return { epoch: epoch, token: token, until: until };
}

// Where the provider comes from.
//
// COORDINATE_PROVIDER names the provider, and COORDINATE_PROVIDER_CONFIG is
// its JSON config. The command that starts the adapter comes from
// COORDINATE_PROVIDER_COMMAND (a JSON array) or the provider's own default,
// which the provider registry holds.
//
// With no provider named, coordinate works exactly as it did before the
// provider surface existed: no external work, no provider tables, no change
// in behavior.
export interface ProviderResolution {
  spec: ProviderSpec | null;
  reason: string | null;
}

// The command each known provider starts with. The core holds no vendor
// logic: it holds the name of the command that speaks the protocol, and the
// adapter holds everything else.
const PROVIDER_COMMANDS: Record<string, string[]> = {
  "vercel-board": ["coordinate-provider-vercel-board"],
};

// The config each known provider needs to reach its own service. The vendor
// details stay here in the core's provider table, not spread through the
// daemon and the CLI.
export interface ProviderDefaults {
  env: Record<string, string>;
  config: Record<string, unknown>;
}

const PROVIDER_DEFAULTS: Record<string, ProviderDefaults> = {
  "vercel-board": {
    env: {},
    config: {},
  },
};

export function resolveProvider(): ProviderResolution {
  const id = process.env["COORDINATE_PROVIDER"];
  if (id === undefined || id.trim() === "") {
    return { spec: null, reason: null };
  }
  const trimmed = id.trim();
  const commandEnv = process.env["COORDINATE_PROVIDER_COMMAND"];
  let command: string[] = [];
  if (commandEnv !== undefined && commandEnv.trim() !== "") {
    try {
      const parsed = JSON.parse(commandEnv) as unknown;
      if (Array.isArray(parsed)) {
        command = parsed.map((v: unknown) => String(v));
      }
    } catch {
      return { spec: null, reason: "COORDINATE_PROVIDER_COMMAND is not a JSON array" };
    }
  } else {
    const known = PROVIDER_COMMANDS[trimmed];
    command = known === undefined ? [] : known.slice();
  }
  if (command.length === 0) {
    return { spec: null, reason: "no command for the provider " + trimmed + " (set COORDINATE_PROVIDER_COMMAND)" };
  }
  let config: Record<string, unknown> = {};
  const configEnv = process.env["COORDINATE_PROVIDER_CONFIG"];
  if (configEnv !== undefined && configEnv.trim() !== "") {
    try {
      const parsed = JSON.parse(configEnv) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      return { spec: null, reason: "COORDINATE_PROVIDER_CONFIG is not a JSON object" };
    }
  }
  const defaults = PROVIDER_DEFAULTS[trimmed];
  if (defaults !== undefined) {
    config = { ...defaults.config, ...config };
  }
  const env: Record<string, string> = {};
  if (defaults !== undefined) {
    for (const k of Object.keys(defaults.env)) {
      env[k] = defaults.env[k];
    }
  }
  // The adapter's own environment is passed through: BOARD_URL and
  // BOARD_TOKEN are the vendor's names, and the vendor reads them.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BOARD_")) {
      const v = process.env[k];
      if (v !== undefined) {
        env[k] = v;
      }
    }
  }
  return {
    spec: { id: trimmed, command: command, env: env, config: config },
    reason: null,
  };
}

// The providers this build knows.
export function knownProviders(): string[] {
  return Object.keys(PROVIDER_COMMANDS);
}
