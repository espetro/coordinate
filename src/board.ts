// Board client: the HTTP(S) surface of a Vercel Board, as coordinate uses it.
//
// Why a client and not the @vercel/board package: coordinate ships as a
// scriptc-compiled static binary with no Node runtime, and the board package
// is Node-only (>=22.18). The board protocol is plain HTTP with JSON bodies,
// so the small set of routes coordinate needs is spoken directly.
//
// Transport, measured on 2026-12-31 (see .agents/docs/research/board-client-spike.md):
//   - node:https with the default trust anchors verifies the canonical board's
//     Let's Encrypt chain out of the box. No CA bundle is needed.
//   - node:http serves a board on loopback (127.0.0.1:4100).
//   - the global fetch() is NOT a usable client in the compiled binary
//     ("TypeError: fetch failed"), so every request goes through node:https or
//     node:http.
//   - node:https.Agent refuses TLS options in scriptc, so `ca` and
//     `rejectUnauthorized` belong on the request, never on an agent.
//
// Identity: the board knows who calls it. A token is a bearer credential the
// board verifies; the profile header says which profile of that principal
// writes. coordinate uses one profile per machine so two devices never share
// an actor.

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { env } from "./env.ts";

export interface BoardConfig {
  /** The board's base URL, without a trailing slash: http://host:4100/api/board */
  url: string;
  /** The bearer token, or null when the board identifies the caller itself. */
  token: string | null;
  /** The profile the writes happen as, e.g. "executor-laptop". */
  profile: string | null;
  /** An extra CA bundle file, for a board whose chain the defaults miss. */
  caFile: string | null;
}

export interface BoardErrorBody {
  code: string;
  message: string;
}

export class BoardError extends Error {
  public status: number;
  public code: string;
  public body: string;

  constructor(status: number, code: string, message: string, body: string) {
    super(status + " " + code + ": " + message);
    this.name = "BoardError";
    this.status = status;
    this.code = code;
    this.body = body;
  }

  /** A claim that is over: released, settled, taken over, or past its lease. */
  get claimLost(): boolean {
    return this.status === 409 && this.code === "claim_lost";
  }
}

export interface BoardClaim {
  epoch: number;
  token: string;
  until: string;
}

export interface BoardTask {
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

export interface BoardConfigResolution {
  config: BoardConfig | null;
  /** Why there is no config, when there is none: the reason is shown to a human. */
  reason: string | null;
}

// The board's own environment variable, honored first: a shell that already
// talks to the board should not need a second setting.
const BOARD_URL_ENV = "BOARD_URL";
const BOARD_TOKEN_ENV = "BOARD_TOKEN";
const BOARD_PROFILE_ENV = "BOARD_PROFILE";
const BOARD_CA_ENV = "BOARD_CA_FILE";

// The token file the board CLI writes for a local board:
// ~/.config/board/local/<hash>.json, shaped { url, token, handle }.
function boardConfigDir(): string {
  const cfg = process.env["XDG_CONFIG_HOME"] || path.join(process.env["HOME"] || "", ".config");
  return path.join(cfg, "board");
}

// Read the token file a local `vb serve` signed, if there is one. The file
// names its own board, so it is only used when the URL matches.
function localBoardToken(url: string): string | null {
  const dir = path.join(boardConfigDir(), "local");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    let parsed: { url?: string; token?: string };
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { url?: string; token?: string };
    } catch {
      continue;
    }
    if (typeof parsed.url === "string" && typeof parsed.token === "string" && sameBoard(parsed.url, url)) {
      return parsed.token;
    }
  }
  return null;
}

// Two board URLs name the same board when they differ only by a trailing
// slash: "https://host/api/board" and "https://host/api/board/".
function sameBoard(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

// Where the board's config comes from, in order: the coordinate env var, the
// board's own env var, then the token file a local board signed. Null when
// there is no board to talk to, which is the normal case: coordinate works
// exactly as it did before without a board.
export function resolveBoardConfig(): BoardConfigResolution {
  const url = env("BOARD_URL", process.env[BOARD_URL_ENV] ?? null);
  if (url === null || url === "") {
    return { config: null, reason: "no board url (set COORDINATE_BOARD_URL or BOARD_URL)" };
  }
  const trimmed = url.replace(/\/+$/, "");
  const token = env("BOARD_TOKEN", process.env[BOARD_TOKEN_ENV] ?? localBoardToken(trimmed));
  const profile = env("BOARD_PROFILE", process.env[BOARD_PROFILE_ENV] ?? null);
  const caFile = env("BOARD_CA_FILE", process.env[BOARD_CA_ENV] ?? null);
  return {
    config: { url: trimmed, token: token === null || token === "" ? null : token, profile: profile === null || profile === "" ? null : profile, caFile: caFile === null || caFile === "" ? null : caFile },
    reason: null,
  };
}

interface HttpResponse {
  status: number;
  body: string;
}

// One HTTP request, over TLS or not.
//
// Three things here are not obvious, all measured on the compiled binary
// (2026-12-31, .agents/docs/research/board-client-spike.md):
//
//   - The transport is chosen by an explicit branch, not by a union of the
//     two modules. `const agent = isTls ? https : http` compiles, and then
//     fails at runtime with "agent.request is not a function".
//   - The options are a literal object in each branch. scriptc has no
//     lowering for `request` with a non-literal options argument, so a shared
//     `opts` record cast to `RequestOptions` does not compile.
//   - The response is read with `setEncoding("utf8")` and a string chunk
//     handler. Without the encoding, the data event carries a Uint8Array and
//     the string concat throws "expected string at $[0], got Uint8Array".
//
// The TLS options belong on the request, never on an agent: scriptc refuses
// them on node:https.Agent.
function requestOnce(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | null,
  timeoutMs: number,
  caFile: string | null,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isTls = parsed.protocol === "https:";
    const hostname = parsed.hostname;
    const port = parsed.port === "" ? (isTls ? 443 : 80) : Number(parsed.port);
    const path = parsed.pathname + parsed.search;
    const onResponse = (res: http.IncomingMessage): void => {
      const chunks: string[] = [];
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        chunks.push(chunk);
      });
      res.on("end", () => {
        resolve({ status: res.statusCode === undefined ? 0 : res.statusCode, body: chunks.join("") });
      });
    };
    // The request setup is the same for both transports; only the module and
    // the CA differ. The literal options object is built in the branch.
    if (isTls) {
      let ca: string | null = null;
      if (caFile !== null) {
        try {
          ca = fs.readFileSync(caFile, "utf8");
        } catch (e) {
          reject(new Error("board ca file unreadable: " + caFile + ": " + (e instanceof Error ? e.message : String(e))));
          return;
        }
      }
      const opts = {
        hostname: hostname,
        port: port,
        path: path,
        method: method,
        headers: headers,
        timeout: timeoutMs,
        ca: ca === null ? undefined : ca,
      };
      const req = https.request(opts, onResponse);
      req.on("error", (e: Error) => {
        reject(e);
      });
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("board request timed out after " + String(timeoutMs) + "ms"));
      });
      if (body !== null) {
        const data = body as string;
        req.write(data);
      }
      req.end();
      return;
    }
    const opts = {
      hostname: hostname,
      port: port,
      path: path,
      method: method,
      headers: headers,
      timeout: timeoutMs,
    };
    const req = http.request(opts, onResponse);
    req.on("error", (e: Error) => {
      reject(e);
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("board request timed out after " + String(timeoutMs) + "ms"));
    });
    if (body !== null) {
      const data = body as string;
      req.write(data);
    }
    req.end();
  });
}

export class BoardClient {
  private cfg: BoardConfig;
  private timeoutMs: number;

  constructor(cfg: BoardConfig, timeoutMs: number) {
    this.cfg = cfg;
    this.timeoutMs = timeoutMs;
  }

  public static fromEnv(timeoutMs: number): BoardClient | null {
    const resolved = resolveBoardConfig();
    if (resolved.config === null) {
      return null;
    }
    return new BoardClient(resolved.config, timeoutMs);
  }

  // How long one board call may take. The default is generous enough for a
  // board across a tailnet, and short enough that a dead board is noticed
  // before the claim goes stale.
  public static defaultTimeoutMs(): number {
    const raw = env("BOARD_TIMEOUT_MS", process.env["BOARD_TIMEOUT_MS"] ?? null);
    if (raw === null) {
      return 15000;
    }
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 15000;
  }

  public get url(): string {
    return this.cfg.url;
  }

  public get profile(): string | null {
    return this.cfg.profile;
  }

  // Headers every write carries. The token says who calls; the profile says
  // which of that caller's profiles writes, so two devices never share an actor.
  private headers(extra: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json" };
    if (this.cfg.token !== null) {
      h["authorization"] = "Bearer " + this.cfg.token;
    }
    if (this.cfg.profile !== null) {
      h["x-board-profile"] = this.cfg.profile;
    }
    for (const k of Object.keys(extra)) {
      h[k] = extra[k];
    }
    return h;
  }

  // One request, with the board's failure shape turned into a BoardError.
  public async call(method: string, path: string, body: unknown): Promise<unknown> {
    const payload = body === null || body === undefined ? null : JSON.stringify(body);
    const headers = this.headers(payload === null ? {} : { "content-type": "application/json" });
    let res: HttpResponse;
    try {
      res = await requestOnce(this.cfg.url + path, method, headers, payload, this.timeoutMs, this.cfg.caFile);
    } catch (e) {
      throw new BoardError(0, "unreachable", e instanceof Error ? e.message : String(e), "");
    }
    if (res.status >= 200 && res.status < 300) {
      if (res.body === "") {
        return null;
      }
      try {
        return JSON.parse(res.body) as unknown;
      } catch {
        return res.body;
      }
    }
    let code = "http_" + String(res.status);
    let message = res.body.slice(0, 400);
    try {
      // The board's failures are { error: { code, message } }.
      const parsed = JSON.parse(res.body) as { error?: Partial<BoardErrorBody> };
      const err = parsed.error;
      if (err !== undefined && err !== null) {
        if (typeof err.code === "string") {
          code = err.code;
        }
        if (typeof err.message === "string") {
          message = err.message;
        }
      }
    } catch {
      // not a JSON body: keep the status-derived code and the raw text
    }
    throw new BoardError(res.status, code, message, res.body);
  }

  // GET /: what the board is and who it thinks we are.
  public async whoami(): Promise<unknown> {
    return await this.call("GET", "/me", null);
  }

  // GET /: the board's discovery document.
  public async discovery(): Promise<unknown> {
    return await this.call("GET", "/", null);
  }

  // GET /tasks?channel=...&state=...: the tasks a caller may see.
  public async listTasks(channel: string, state: string, limit: number): Promise<BoardTask[]> {
    const q = new URLSearchParams();
    q.set("channel", channel);
    if (state !== "") {
      q.set("state", state);
    }
    q.set("limit", String(limit));
    const raw = (await this.call("GET", "/tasks?" + q.toString(), null)) as { tasks?: unknown };
    const tasks: unknown[] = Array.isArray(raw.tasks) ? (raw.tasks as unknown[]) : [];
    const out: BoardTask[] = [];
    for (const t of tasks) {
      const parsed = parseTask(t);
      if (parsed !== null) {
        out.push(parsed);
      }
    }
    return out;
  }

  // POST /tasks/claim: take the oldest ready task in a channel, with the
  // labels it must have. The answer carries the claim's epoch and token, the
  // two things every later write must carry.
  public async claimTask(channel: string, labels: Record<string, string>, leaseS: number, waitS: number): Promise<{ task: BoardTask; claim: BoardClaim } | null> {
    const body: Record<string, unknown> = { channel: channel };
    if (Object.keys(labels).length > 0) {
      body["label"] = labels;
    }
    if (leaseS > 0) {
      body["lease"] = leaseS;
    }
    if (waitS > 0) {
      body["wait"] = waitS;
    }
    const raw = (await this.call("POST", "/tasks/claim", body)) as { task?: unknown; claim?: unknown };
    if (raw.task === null || raw.task === undefined) {
      return null;
    }
    const task = parseTask(raw.task);
    const claim = parseClaim(raw.claim);
    if (task === null || claim === null) {
      return null;
    }
    return { task: task, claim: claim };
  }

  // POST /tasks/:id/renew: extend the claim's lease. A claim that is over
  // answers 409 claim_lost, and the caller must stop the work it was doing.
  public async renewTask(id: string, claim: BoardClaim, leaseS: number): Promise<string> {
    const body: Record<string, unknown> = { epoch: claim.epoch, token: claim.token };
    if (leaseS > 0) {
      body["lease"] = leaseS;
    }
    const raw = (await this.call("POST", "/tasks/" + encodeURIComponent(id) + "/renew", body)) as { until?: unknown };
    return typeof raw.until === "string" ? raw.until : claim.until;
  }

  // POST /tasks/:id/complete: the task is done. A claim that is over answers
  // 409 claim_lost, and the work must not be reported as done.
  public async completeTask(id: string, claim: BoardClaim, result: string): Promise<void> {
    await this.call("POST", "/tasks/" + encodeURIComponent(id) + "/complete", { epoch: claim.epoch, token: claim.token, result: result });
  }

  // POST /tasks/:id/fail: the task gave up, with why.
  public async failTask(id: string, claim: BoardClaim, reason: string): Promise<void> {
    await this.call("POST", "/tasks/" + encodeURIComponent(id) + "/fail", { epoch: claim.epoch, token: claim.token, reason: reason });
  }

  // POST /tasks/:id/release: give the task back, ready again.
  public async releaseTask(id: string, claim: BoardClaim): Promise<void> {
    await this.call("POST", "/tasks/" + encodeURIComponent(id) + "/release", { epoch: claim.epoch, token: claim.token });
  }

  // POST /tasks: make a task. The id is an idempotency key: the same id with
  // the same body makes no second task.
  public async createTask(channel: string, text: string, labels: Record<string, string>, id: string | null): Promise<BoardTask> {
    const body: Record<string, unknown> = { channel: channel, text: text };
    if (Object.keys(labels).length > 0) {
      body["labels"] = labels;
    }
    if (id !== null && id !== "") {
      body["id"] = id;
    }
    const raw = (await this.call("POST", "/tasks", body)) as { task?: unknown };
    const task = parseTask(raw.task);
    if (task === null) {
      throw new BoardError(0, "bad_response", "the board answered a task with no task", "");
    }
    return task;
  }
}

// A task's root is a message; its id and text live there, and its state in the
// `task` object beside it.
function parseTask(raw: unknown): BoardTask | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const message = (typeof obj["message"] === "object" && obj["message"] !== null ? obj["message"] : obj) as Record<string, unknown>;
  const id = message["id"];
  if (typeof id !== "string" && typeof id !== "number") {
    return null;
  }
  // The task's own view lives beside the message in a claim answer, and inside
  // the message in a thread summary. Look in both, so one parse reads either.
  const taskSource = (typeof obj["task"] === "object" && obj["task"] !== null ? obj["task"] : null) ?? (typeof message["task"] === "object" && message["task"] !== null ? message["task"] : null);
  const task = (taskSource === null ? {} : taskSource) as Record<string, unknown>;
  const claim = (typeof task["claim"] === "object" && task["claim"] !== null ? task["claim"] : {}) as Record<string, unknown>;
  const labels: Record<string, string> = {};
  const rawLabels = message["labels"];
  if (typeof rawLabels === "object" && rawLabels !== null) {
    for (const k of Object.keys(rawLabels as Record<string, unknown>)) {
      const v = (rawLabels as Record<string, unknown>)[k];
      labels[k] = typeof v === "string" ? v : String(v);
    }
  }
  const rawNeeds: unknown = task["needs"];
  const needs: string[] = Array.isArray(rawNeeds) ? (rawNeeds as unknown[]).map((n: unknown) => String(n)) : [];
  const text = typeof message["text"] === "string" ? message["text"] : "";
  return {
    id: String(id),
    state: typeof task["state"] === "string" ? task["state"] : "unknown",
    epoch: typeof task["epoch"] === "number" ? task["epoch"] : 0,
    owner: typeof task["owner"] === "string" ? task["owner"] : null,
    needs: needs,
    claimUntil: typeof claim["until"] === "string" ? claim["until"] : null,
    result: typeof task["result"] === "string" ? task["result"] : null,
    reason: typeof task["reason"] === "string" ? task["reason"] : null,
    labels: labels,
    text: text,
  };
}

function parseClaim(raw: unknown): BoardClaim | null {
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
