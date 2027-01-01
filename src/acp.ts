// ACP agent-session lane, built on @chttp/acp.
//
// The Python daemon spawned an external `fleet-acp` wrapper that spoke Agent Client
// Protocol JSON-RPC 2.0 (ndjson over the agent's stdin/stdout) and printed a
// {"sessionId": ...} line for the dispatcher to persist. This port speaks the protocol
// directly: the daemon spawns the agent command from a registry file (same
// {"<name>": {"command": ..., "args": [...]}} format), runs initialize, session/new or
// session/load, then session/prompt and waits for the stopReason.
//
// The protocol machinery (JSON-RPC framing, request correlation, capability
// negotiation, reverse-request dispatch) now lives in @chttp/acp. This module
// keeps the daemon-shaped surface coordinate depends on: the registry loader,
// the payload reader, the job lifecycle, and the process-group teardown.
//
// The registry default mirrors the bench: bench/agents.stub.json next to the repo root.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "@chttp/val";
import { env, dbPath } from "./env.ts";
import * as q from "./queue.ts";
import { Database } from "@cutils/sqlite";
import { AgentSpecSchema } from "./schemas.ts";
// Effect v4 for the request/response lifetime: Effect.callback replaces the
// hand-rolled 10ms poll loop, and acquireRelease scopes the agent process to
// the session turn. Deep function-style imports, like daemon.ts.
import { callback, fail, flatMap, gen, runPromise, scoped, succeed } from "effect/Effect";
import type { Effect } from "effect/Effect";

import { AcpClient as AcpInnerClient, Transport } from "@chttp/acp";
import type {
  ContentBlock,
  JsonRpcRequest,
  JsonRpcResponse,
  RequestId,
  SessionRequestPermissionParams,
  FsReadTextFileParams,
  FsWriteTextFileParams,
  TerminalCreateParams,
  TerminalOutputParams,
  TerminalWaitForExitParams,
  TerminalKillParams,
  TerminalReleaseParams,
  ElicitationCreateParams,
} from "@chttp/acp";

// Re-export the ACP handler parameter/result types so callers don't need
// a direct @chttp/acp import.
export type {
  SessionRequestPermissionParams,
  SessionRequestPermissionResult,
  FsReadTextFileParams,
  FsReadTextFileResult,
  FsWriteTextFileParams,
  FsWriteTextFileResult,
  TerminalCreateParams,
  TerminalCreateResult,
  TerminalOutputParams,
  TerminalOutputResult,
  TerminalWaitForExitParams,
  TerminalWaitForExitResult,
  TerminalKillParams,
  TerminalKillResult,
  TerminalReleaseParams,
  TerminalReleaseResult,
  ElicitationCreateParams,
  ElicitationCreateResult,
} from "@chttp/acp";

export const PROTOCOL_VERSION = 1;

export interface AgentSpec {
  command: string;
  args: string[];
}

export interface AcpOutcome {
  sessionId: string;
  stopReason: string;
  promptError: string | null;
  exitCode: number | null;
}

// Registry lookup: a JSON file mapping agent names to {command, args}. Resolve order
// mirrors the Python lane: explicit --registry beats the default next to the repo root.
export function loadRegistry(p: string | null): Record<string, AgentSpec> {
  const file = p === null || p === "" ? path.resolve("bench", "agents.stub.json") : path.resolve(p);
  const text = fs.readFileSync(file, "utf8");
  const raw = JSON.parse(text) as Record<string, { command: string; args?: string[] }>;
  const out: Record<string, AgentSpec> = {};
  for (const name of Object.keys(raw)) {
    const spec = raw[name];
    const r = v.safeParse(AgentSpecSchema, spec);
    if (!r.success) {
      const issues: string[] = [];
      if (r.issues !== null) {
        for (let i = 0; i < r.issues.length; i++) {
          const issue = r.issues[i];
          const where = issue.path === null ? "" : issue.path.join(".") + ": ";
          issues.push(where + issue.type);
        }
      }
      throw new Error("registry entry for " + name + " failed schema: " + issues.join(", "));
    }
    const parsed = r.output as { command: string; args?: string[] };
    out[name] = { command: parsed.command, args: parsed.args === undefined ? [] : parsed.args };
  }
  return out;
}

// JSON-RPC 2.0 framing types. scriptc subset: concrete, no unions with undefined members.
export interface RpcResponse {
  id: number;
  result: Record<string, unknown> | null;
  error: { code: number; message: string } | null;
}

export interface RpcNotification {
  method: string;
  params: Record<string, unknown>;
}

// One newline-delimited JSON-RPC message off the agent's stdout, tagged by shape.
export interface AgentMessage {
  response: RpcResponse | null;
  notification: RpcNotification | null;
}

export function parseAgentLine(line: string): AgentMessage | null {
  const s = line.trim();
  if (s === "") {
    return null;
  }
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null; // non-JSON noise on stdout is skipped, like the Python read loop
  }
  const hasId = msg["id"] !== undefined && msg["id"] !== null;
  const hasResultOrError = msg["result"] !== undefined || msg["error"] !== undefined;
  if (hasId && hasResultOrError) {
    const err = msg["error"] as { code: number; message: string } | null | undefined;
    return {
      response: {
        id: msg["id"] as number,
        result:
          (msg["result"] as Record<string, unknown> | undefined) === undefined
            ? null
            : (msg["result"] as Record<string, unknown>),
        error: err === undefined || err === null ? null : { code: err.code, message: err.message },
      },
      notification: null,
    };
  }
  if (msg["method"] !== undefined) {
    const params = msg["params"] as Record<string, unknown> | undefined;
    return {
      response: null,
      notification: { method: msg["method"] as string, params: params === undefined ? {} : params },
    };
  }
  return null;
}

// The stopReason of a session/prompt result: "end_turn" when absent, like the bench client.
export function stopReasonOf(result: Record<string, unknown> | null): string {
  if (result !== null && typeof result["stopReason"] === "string") {
    return result["stopReason"];
  }
  return "end_turn";
}

// ProcTransport: a @chttp/acp Transport over an ALREADY-SPAWNED child process.
//
// coordinate spawns the agent itself, detached, in its own process group, with
// stderr redirected to the attempt's log file (an fd, not a pipe). The
// @chttp/acp StdioTransport spawns its own child with a fixed stdio shape, so
// the daemon needs this adapter to keep its spawn semantics.
//
// The framing rules are the same as StdioTransport's: responses carry an id
// and a result or an error, reverse-requests carry an id and a method,
// notifications carry only a method.
export class ProcTransport extends Transport {
  _proc: cp.ChildProcess;
  _buffer: string;
  _closed: boolean;
  _stderrTail: string;
  // Pending table: request id -> index into _pendOk/_pendErr.
  _pend: { [k: string]: number };
  _pendOk: ((r: JsonRpcResponse) => void)[];
  _pendErr: ((e: Error) => void)[];

  constructor(proc: cp.ChildProcess) {
    super();
    this._proc = proc;
    this._buffer = "";
    this._closed = false;
    this._stderrTail = "";
    this._pend = {};
    this._pendOk = [];
    this._pendErr = [];
    const stdout = proc.stdout;
    if (stdout !== null && stdout !== undefined) {
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        this._buffer = this._buffer + chunk;
        this.drain();
      });
      stdout.on("end", () => {
        this._closed = true;
        this.failAll("agent stdout closed");
      });
      stdout.on("error", () => {
        this._closed = true;
        this.failAll("agent stdout error");
      });
    }
    const stderr = proc.stderr;
    if (stderr !== null && stderr !== undefined) {
      stderr.on("data", (chunk: Uint8Array) => {
        this._stderrTail = (this._stderrTail + new TextDecoder().decode(chunk)).slice(-2048);
      });
    }
    proc.on("error", () => {
      this._closed = true;
      this.failAll("agent process error");
    });
    proc.on("exit", (code: number | null) => {
      this._closed = true;
      if (code !== 0 && code !== null) {
        this.failAll("agent exited " + String(code) + ": " + this._stderrTail);
      }
    });
  }

  // Reads complete lines out of the buffer and routes each one.
  drain(): void {
    for (;;) {
      const nl = this._buffer.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = this._buffer.slice(0, nl);
      this._buffer = this._buffer.slice(nl + 1);
      if (line.trim().length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // agents may print non-RPC noise
      }
      if (parsed === null || typeof parsed !== "object") {
        continue;
      }
      const msgEnv = parsed as { [k: string]: unknown };
      const hasId = msgEnv["id"] !== undefined && msgEnv["id"] !== null;
      const hasResultOrError = msgEnv["result"] !== undefined || msgEnv["error"] !== undefined;
      const hasMethod = typeof msgEnv["method"] === "string";
      if (hasId && hasResultOrError && !hasMethod) {
        const key = this.idKey(msgEnv["id"] as RequestId);
        const idx = this._pend[key];
        if (idx !== undefined) {
          const ok = this._pendOk[idx];
          this.dropPending(key, idx);
          ok(msgEnv as unknown as JsonRpcResponse);
          continue;
        }
      } else if (hasMethod && hasId) {
        // A reverse-request from the agent (has both method and id).
        this.emitReverse(msgEnv as unknown as JsonRpcRequest);
        continue;
      } else if (hasMethod) {
        // A notification from the agent (method, no id).
        this.emitNote(msgEnv as unknown as JsonRpcRequest);
        continue;
      }
      // Unmatched response or malformed message — drop.
    }
  }

  idKey(id: RequestId): string {
    return typeof id === "number" ? "#" + String(id) : id;
  }

  // Removes one pending entry; array splices shift every later index, so the
  // id->index record is re-keyed in the same pass.
  dropPending(key: string, idx: number): void {
    delete this._pend[key];
    this._pendOk.splice(idx, 1);
    this._pendErr.splice(idx, 1);
    for (const k in this._pend) {
      if (this._pend[k] > idx) {
        this._pend[k] = this._pend[k] - 1;
      }
    }
  }

  failAll(reason: string): void {
    while (this._pendErr.length > 0) {
      const cb = this._pendErr.shift();
      if (cb !== null && cb !== undefined) {
        cb(new Error(reason));
      }
    }
    this._pendOk = [];
    this._pend = {};
  }

  send(msg: Record<string, unknown>): void {
    const stdin = this._proc.stdin;
    if (stdin === null || stdin === undefined || this._closed) {
      throw new Error("agent stdin closed");
    }
    // EPIPE on a dead agent surfaces as an async stdin 'error' event, not as
    // a thrown write: swallow it here so an unhandled event cannot crash the
    // daemon. The client is marked closed, which fails the pending request
    // through failAll; the next send throws the typed "agent stdin closed".
    stdin.on("error", () => {
      this._closed = true;
    });
    stdin.write(JSON.stringify(msg) + "\n");
  }

  request(req: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    const id = req.id;
    if (id === undefined || id === null) {
      // A notification: write the line, answer with an empty envelope.
      try {
        this.send({
          jsonrpc: "2.0",
          method: req.method,
          params: req.params === undefined ? {} : req.params,
        });
      } catch {
        // best-effort, like the old notify()
      }
      return Promise.resolve({ jsonrpc: "2.0", id: "", result: {} });
    }
    const key = this.idKey(id);
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const idx = this._pend[key];
          if (idx !== undefined) {
            this.dropPending(key, idx);
          }
          reject(new Error(req.method + " timed out"));
        }
      }, timeoutMs);
      // The timer must not keep the process alive on its own. The cast is
      // narrowed to a named interface (not an inline object type) so scriptc
      // can lower the method call.
      timer.unref();
      this._pend[key] = this._pendOk.length;
      this._pendOk.push((r: JsonRpcResponse) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(r);
        }
      });
      this._pendErr.push((e: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(e);
        }
      });
      try {
        this.send({
          jsonrpc: "2.0",
          id: id,
          method: req.method,
          params: req.params === undefined ? {} : req.params,
        });
      } catch (e) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const idx = this._pend[key];
          if (idx !== undefined) {
            this.dropPending(key, idx);
          }
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      }
    });
  }

  // Writes a JSON-RPC response back to the agent (for reverse-requests).
  sendResponse(res: JsonRpcResponse): void {
    try {
      this.send({
        jsonrpc: "2.0",
        id: res.id,
        result: res.result === undefined ? null : res.result,
        error: res.error === undefined ? null : res.error,
      });
    } catch {
      // the agent is gone; nothing to answer
    }
  }

  close(): Promise<void> {
    this._closed = true;
    this.failAll("transport closed");
    return Promise.resolve();
  }
}

// Coordinate's ACP client facade over @chttp/acp's AcpClient.
//
// The protocol work is @chttp/acp's; this class keeps coordinate's Effect-shaped
// surface (requestEffect and friends) so the daemon's turn program stays ordinary
// Effect code, and provides the generic request() escape hatch for tests.
// Lifts one promise into an Effect that fails with an Error. callback (not
// tryPromise) keeps the lifting primitive in the subset the static tier
// already proves: tryPromise's options record carries two functions, which
// the subset rules ban as a value.
function lift<A>(p: () => Promise<A>): Effect<A, Error> {
  return callback<A, Error>((resume) => {
    p().then(
      (a) => resume(succeed(a)),
      (e: unknown) => resume(fail(e instanceof Error ? e : new Error(String(e)))),
    );
  });
}

// An Effect that succeeds with void.
const VOID: Effect<void, Error> = succeed(undefined);

export class AcpClient {
  _inner: AcpInnerClient;
  _transport: ProcTransport;
  _proc: cp.ChildProcess;
  // Generic-request id counter. The wire id is the string "c<n>" so these
  // requests never collide with the inner client's numeric ids (1, 2, 3...);
  // the public RpcResponse keeps the historical numeric shape.
  _requestId = 1;

  constructor(proc: cp.ChildProcess, onNotification: (n: RpcNotification) => void) {
    this._proc = proc;
    this._transport = new ProcTransport(proc);
    this._inner = new AcpInnerClient({
      name: "coordinate",
      version: "0.7.5",
      transport: this._transport,
      timeoutMs: 30000,
      promptTimeoutMs: 3600000,
    });
    // Route @chttp/acp notifications to the legacy callback (session/update etc.)
    this._inner.onNotification((n: JsonRpcRequest) => {
      const params = n.params === undefined ? {} : (n.params as Record<string, unknown>);
      onNotification({ method: n.method, params: params });
    });
  }

  // The @chttp/acp client underneath, for callers that want the full surface.
  inner(): AcpInnerClient {
    return this._inner;
  }

  // The ProcTransport underneath, exposed for callers that need to send raw
  // JSON-RPC requests or responses (e.g. session/load when the agent does not
  // advertise the capability, or test doubles that need to craft responses).
  transport(): ProcTransport {
    return this._transport;
  }

  // ---------- reverse-request handlers ----------
  //
  // ACP is bidirectional: the agent can call back into the client for a
  // permission decision, a file read or write, a terminal, or an
  // elicitation. @chttp/acp dispatches those and answers the agent; these
  // pass-throughs let a caller install the decision policy without knowing
  // the package's internals.

  onPermissionRequest(h: (p: SessionRequestPermissionParams) => unknown): this {
    this._inner.onPermissionRequest(h);
    return this;
  }

  onFsReadTextFile(h: (p: FsReadTextFileParams) => unknown): this {
    this._inner.onFsReadTextFile(h);
    return this;
  }

  onFsWriteTextFile(h: (p: FsWriteTextFileParams) => unknown): this {
    this._inner.onFsWriteTextFile(h);
    return this;
  }

  onTerminalCreate(h: (p: TerminalCreateParams) => unknown): this {
    this._inner.onTerminalCreate(h);
    return this;
  }

  onTerminalOutput(h: (p: TerminalOutputParams) => unknown): this {
    this._inner.onTerminalOutput(h);
    return this;
  }

  onTerminalWaitForExit(h: (p: TerminalWaitForExitParams) => unknown): this {
    this._inner.onTerminalWaitForExit(h);
    return this;
  }

  onTerminalKill(h: (p: TerminalKillParams) => unknown): this {
    this._inner.onTerminalKill(h);
    return this;
  }

  onTerminalRelease(h: (p: TerminalReleaseParams) => unknown): this {
    this._inner.onTerminalRelease(h);
    return this;
  }

  onElicitation(h: (p: ElicitationCreateParams) => unknown): this {
    this._inner.onElicitation(h);
    return this;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this._inner.notify(method, params);
  }

  // Generic request/response: sends a JSON-RPC call and returns the raw envelope.
  // Uses a string-prefixed id space ("c1", "c2"...) to avoid colliding with the
  // inner client's numeric ids (1, 2, 3...).
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<RpcResponse> {
    return runPromise(this.requestEffect(method, params, timeoutMs));
  }

  requestEffect(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Effect<RpcResponse, Error> {
    const rid = this._requestId;
    this._requestId = this._requestId + 1;
    const strId = "c" + String(rid);
    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: strId,
      method: method,
      params: params,
    };
    return lift(() => this._transport.request(req, timeoutMs)).pipe(
      flatMap((res) =>
        // Map the raw JsonRpcResponse to coordinate's RpcResponse envelope.
        // The id is our numeric counter, not the wire id.
        succeed({
          id: rid,
          result: res.result === undefined ? null : (res.result as Record<string, unknown>),
          error:
            res.error === undefined ? null : { code: res.error.code, message: res.error.message },
        }),
      ),
    );
  }

  // initialize: verify the protocol handshake before any session work.
  async initialize(): Promise<void> {
    await this.initializeEffect();
  }

  // The Effect-shaped siblings of the four protocol calls. The async ones are
  // thin wrappers over these, so the daemon can drive the turn as one Effect
  // program while the tests can still await a promise.
  initializeEffect(): Effect<void, Error> {
    return lift(() => this._inner.initialize()).pipe(
      flatMap((res) => {
        if (res === undefined) {
          return fail(new Error("initialize failed: no result"));
        }
        // res is InitializeResult; we just need it to succeed.
        return VOID;
      }),
    );
  }

  newSessionEffect(cwd: string): Effect<string, Error> {
    return lift(() => this._inner.newSession({ cwd: cwd, mcpServers: [] })).pipe(
      flatMap((sid) => {
        if (sid === undefined || sid === null) {
          return fail(new Error("session/new failed: no sessionId in result"));
        }
        return succeed(String(sid));
      }),
    );
  }

  loadSessionEffect(sessionId: string, cwd: string): Effect<void, Error> {
    // Try the typed loadSession first (it checks the agent's loadSession
    // capability). If the agent doesn't advertise it, fall back to a raw
    // session/load request so the AGENT's own error ("unknown session")
    // surfaces instead of a client-side capability refusal.
    return lift(async () => {
      try {
        await this._inner.loadSession({ sessionId: sessionId, cwd: cwd, mcpServers: [] });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("does not advertise loadSession")) {
          throw e;
        }
        const rid = this._requestId;
        this._requestId = this._requestId + 1;
        const req: JsonRpcRequest = {
          jsonrpc: "2.0",
          id: "c" + String(rid),
          method: "session/load",
          params: { sessionId: sessionId, cwd: cwd, mcpServers: [] },
        };
        const res = await this._transport.request(req, 60000);
        if (res.error !== undefined && res.error !== null) {
          // oxlint-disable-next-line preserve-caught-error -- throwing agent error, not caught error
          throw new Error("session/load failed: " + res.error.message, {
            cause: new Error("JSON-RPC " + String(res.error.code) + ": " + res.error.message),
          });
        }
      }
    }).pipe(flatMap((_res) => VOID));
  }

  promptEffect(sessionId: string, text: string): Effect<string, Error> {
    return lift(() =>
      this._inner.prompt(sessionId, [{ type: "text", text: text } as ContentBlock]),
    ).pipe(
      flatMap((res) => {
        if (res === undefined || res === null) {
          return fail(new Error("session/prompt failed: no result"));
        }
        return succeed(stopReasonOf(res as unknown as Record<string, unknown>));
      }),
    );
  }

  async newSession(cwd: string): Promise<string> {
    return runPromise(this.newSessionEffect(cwd));
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    await runPromise(this.loadSessionEffect(sessionId, cwd));
  }

  async prompt(sessionId: string, text: string): Promise<string> {
    return runPromise(this.promptEffect(sessionId, text));
  }

  cancel(sessionId: string): boolean {
    // Best-effort notification, like the Python _acp_cancel: failures are swallowed.
    try {
      this._inner.cancel(sessionId);
      return true;
    } catch {
      return false;
    }
  }
}

// Resolve the agent command. COORDINATE_ACP_CMD ("node /path/to/agent.js", shlex-free:
// split on spaces) overrides the registry, mirroring the env override the Python daemon
// used for its fleet-acp wrapper.
export function agentCommand(spec: AgentSpec): string[] {
  const override = env("ACP_CMD");
  if (override !== null && override !== "") {
    return override.split(" ").filter((t) => t !== "");
  }
  const out: string[] = [spec.command];
  for (const a of spec.args) {
    out.push(a);
  }
  return out;
}

export interface AcpPayload {
  agent: string;
  cwd: string;
  prompt: string;
  registry: string | null;
  session: string | null;
}

export function isAcpPayload(p: q.Payload): boolean {
  return typeof (p as unknown as Record<string, unknown>)["agent"] === "string";
}

export function acpPayloadOf(p: q.Payload): AcpPayload {
  const r = p as unknown as Record<string, unknown>;
  return {
    agent: String(r["agent"]),
    cwd: r["cwd"] === null || r["cwd"] === undefined ? process.cwd() : String(r["cwd"]),
    prompt: String(r["prompt"]),
    registry: (r["registry"] === undefined ? null : String(r["registry"])) || null,
    session:
      (r["session"] === undefined || r["session"] === null ? null : String(r["session"])) || null,
  };
}

export function agentPidFile(jid: number): string {
  return path.join(path.dirname(path.resolve(dbPath())), "pids", jid + ".agent");
}

export interface AcpHandle {
  proc: cp.ChildProcess;
  client: AcpClient;
  jid: number;
  settled: boolean;
  done: boolean;
  exitCode: number | null;
  failure: string | null;
  sessionId: string | null;
}

// startAcpJob: the daemon-side lane entry (port of daemon.py spawn_acp + the client loop
// that used to live in the fleet-acp wrapper). Spawns the agent synchronously (detached,
// own process group, stdin/stdout pipes), persists the pid in <db-dir>/pids/<jid>.agent,
// then runs initialize -> session/new|session/load -> session/prompt on the returned
// promise. The sessionId is persisted into the job payload the moment it exists
// (q.setSession) so a restarted dispatcher resumes the SAME session via session/load.
// Completion is the prompt response (stopReason); `settled` flips when the turn ends.
export function startAcpJob(
  db: Database,
  jid: number,
  owner: string,
  payload: AcpPayload,
  jobEnv: Record<string, string>,
  stderrFd: number | null = null,
): AcpHandle {
  const registry = loadRegistry(payload.registry);
  const spec = registry[payload.agent];
  if (spec === undefined) {
    if (stderrFd !== null) {
      fs.closeSync(stderrFd);
    }
    throw new Error("unknown acp agent: " + payload.agent);
  }
  const cmd = agentCommand(spec);
  const pidfile = agentPidFile(jid);
  fs.mkdirSync(path.dirname(pidfile), { recursive: true });
  try {
    fs.unlinkSync(pidfile);
  } catch {
    // not there
  }
  // stderr goes to the attempt's log file when the daemon captured one; the
  // agent's stdout stays a pipe because it carries the JSON-RPC stream. The
  // two spawn forms stay separate: scriptc lowers each stdio literal form.
  const proc =
    stderrFd === null
      ? cp.spawn(cmd[0], cmd.slice(1), {
          cwd: payload.cwd,
          detached: true,
          env: jobEnv,
          stdio: ["pipe", "pipe", "inherit"],
        })
      : cp.spawn(cmd[0], cmd.slice(1), {
          cwd: payload.cwd,
          detached: true,
          env: jobEnv,
          stdio: ["pipe", "pipe", stderrFd],
        });
  if (stderrFd !== null) {
    // The parent's copy closes right after the spawn; the child holds its own.
    fs.closeSync(stderrFd);
  }
  if (proc.pid === undefined || proc.pid === null) {
    throw new Error("acp agent spawn failed: " + cmd[0]);
  }
  try {
    fs.writeFileSync(pidfile, String(proc.pid) + "\n");
  } catch {
    // the pidfile is best-effort for the reaper
  }
  q.setProc(db, jid, owner, proc.pid);
  const handle: AcpHandle = {
    proc,
    client: new AcpClient(proc, (_n) => {}),
    jid,
    settled: false,
    done: false,
    exitCode: null,
    failure: null,
    sessionId: payload.session,
  };
  proc.on("exit", (code: number | null) => {
    handle.exitCode = code;
  });
  const drive = async (): Promise<void> => {
    // The agent process is the resource; acquireRelease scopes its lifetime to
    // the turn, so the release (terminate the group, close stdin, drop the
    // pidfile) runs on every exit path, whether the turn ended or failed.
    const program = scoped(
      gen(function* () {
        const stop = yield* gen(function* () {
          yield* handle.client.initializeEffect();
          if (payload.session !== null && payload.session !== "") {
            yield* handle.client.loadSessionEffect(payload.session, payload.cwd);
            handle.sessionId = payload.session;
          } else {
            const created = yield* handle.client.newSessionEffect(payload.cwd);
            handle.sessionId = created;
            q.setSession(db, jid, owner, created);
          }
          return yield* handle.client.promptEffect(
            handle.sessionId === null ? "" : handle.sessionId,
            payload.prompt,
          );
        });
        handle.done = true;
        handle.failure = stop === "end_turn" ? null : "stopReason: " + stop;
      }),
    );
    try {
      await runPromise(program);
    } catch (e) {
      handle.failure = e instanceof Error ? e.message : String(e);
    } finally {
      handle.settled = true;
      releaseAgent(proc, pidfile);
    }
  };
  void drive();
  return handle;
}

// releaseAgent: terminate the agent's process group and drop its pidfile.
// The wrapper's teardown, kept as a plain function so the acquireRelease
// release and the failure path share one implementation.
function releaseAgent(proc: cp.ChildProcess, pidfile: string): void {
  const pid = proc.pid;
  if (pid !== undefined && pid !== null) {
    try {
      if (process.platform !== "win32") {
        process.kill(-pid, "SIGTERM");
      } else {
        process.kill(pid, "SIGTERM");
      }
    } catch {
      // already gone
    }
  }
  const stdin = proc.stdin;
  if (stdin !== null && stdin !== undefined) {
    stdin.end();
  }
  proc.unref();
  try {
    fs.unlinkSync(pidfile);
  } catch {
    // already gone
  }
}

// Completion check for the daemon poll: an ACP job is finished when the spawnAcpJob
// promise settled (failure set on error, done set on a normal turn end).
export function acpFinished(h: AcpHandle): boolean {
  return h.done || h.failure !== null;
}
