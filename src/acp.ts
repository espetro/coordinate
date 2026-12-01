// ACP agent-session lane. The daemon speaks Agent Client Protocol JSON-RPC 2.0
// (ndjson over the agent's stdin/stdout) itself: it spawns the command the
// registry names (src/agents.ts), runs initialize, session/new or session/load,
// then session/prompt and waits for the stopReason. While the turn runs it
// answers the agent's permission requests from the job's policy and writes the
// agent's messages and tool calls to the attempt's stdout log.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { dbPath } from "./env.ts";
import * as q from "./queue.ts";
import { Database } from "@cutils/sqlite";
import { missingCommand, resolveAgentCommand } from "./agents.ts";
// Effect v4 for the request/response lifetime: Effect.callback replaces the
// hand-rolled 10ms poll loop, and acquireRelease scopes the agent process to
// the session turn. Deep function-style imports, like daemon.ts.
import { callback, fail, flatMap, gen, runPromise, scoped, succeed } from "effect/Effect";
import type { Effect } from "effect/Effect";

export const PROTOCOL_VERSION = 1;

export interface AcpOutcome {
  sessionId: string;
  stopReason: string;
  promptError: string | null;
  exitCode: number | null;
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

// A call the agent makes on us. The id is echoed back untouched: JSON-RPC
// allows numbers and strings.
export interface RpcRequest {
  id: unknown;
  method: string;
  params: Record<string, unknown>;
}

// One newline-delimited JSON-RPC message off the agent's stdout, tagged by shape.
export interface AgentMessage {
  response: RpcResponse | null;
  notification: RpcNotification | null;
  request: RpcRequest | null;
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
        result: (msg["result"] as Record<string, unknown> | undefined) === undefined ? null : (msg["result"] as Record<string, unknown>),
        error: err === undefined || err === null ? null : { code: err.code, message: err.message },
      },
      notification: null,
      request: null,
    };
  }
  if (msg["method"] !== undefined) {
    const params = msg["params"] as Record<string, unknown> | undefined;
    const body: Record<string, unknown> = params === undefined ? {} : params;
    if (hasId) {
      return { response: null, notification: null, request: { id: msg["id"], method: msg["method"] as string, params: body } };
    }
    return { response: null, notification: { method: msg["method"] as string, params: body }, request: null };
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

// How the daemon answers session/request_permission. Nobody is watching a queued
// session, so the default refuses; a job opts into "allow" at enqueue.
export const PERMISSION_REJECT = "reject";
export const PERMISSION_ALLOW = "allow";

export interface PermissionOption {
  optionId: string;
  kind: string;
}

// The option to select for a policy: the one-time choice before the persistent
// one. null means no option fits, which is answered as "cancelled".
export function choosePermission(policy: string, options: PermissionOption[]): PermissionOption | null {
  const wanted: string[] = policy === PERMISSION_ALLOW ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of wanted) {
    for (const o of options) {
      if (o.kind === kind) {
        return o;
      }
    }
  }
  return null;
}

export interface PermissionDecision {
  decision: string;
  title: string;
  // true when the answer was already journaled by an earlier daemon: count it,
  // but do not record it again.
  replayed: boolean;
}

interface PendingSlot {
  resolved: boolean;
  response: RpcResponse | null;
  resume: ((e: Effect<RpcResponse, Error>) => void) | null;
}

// A failed RPC response as an Effect error. A plain function, not an inline
// effect constructor call inside callback bodies, so the shape stays obvious.
function failRequest(message: string): Effect<RpcResponse, Error> {
  return fail(new Error(message));
}

// mapResponse: the protocol calls all answer with an RpcResponse whose
// `error` field carries the failure. This turns one into an Effect that
// fails with an Error, so the turn program reads as ordinary Effect code.
function mapResponse<A>(f: (r: RpcResponse) => A): (self: Effect<RpcResponse, Error>) => Effect<A, Error> {
  return (self) =>
    flatMap(self, (r) => {
      try {
        return succeed(f(r));
      } catch (e) {
        return fail(e instanceof Error ? e : new Error(String(e)));
      }
    });
}

// Minimal ACP client over a child process's stdin/stdout. The daemon calls request()
// (fire and await) and notify(), reads agent notifications through the
// onNotification callback, and learns about permission answers through
// onPermission.
export class AcpClient {
  private proc: cp.ChildProcess | null;
  // Journal-backed runs have no child process: bytes arrive through feed() and
  // leave through the writer.
  private writer: ((line: string) => void) | null = null;
  private onNote: (n: RpcNotification) => void;
  // Ids of agent requests already answered in the journal (adoption only).
  answered = new Set<number>();
  private nextId = 1;
  // A Map, not a Record: `delete map.get(key)` compiles under scriptc where
  // `delete obj[numberKey]` is SC1090, and the daemon needs this file static.
  private pending = new Map<number, PendingSlot>();
  private buffer = "";
  private closed = false;
  private cancelled = false;
  permission: string = PERMISSION_REJECT;
  onPermission: ((d: PermissionDecision) => void) | null = null;

  constructor(proc: cp.ChildProcess | null, onNotification: (n: RpcNotification) => void) {
    this.proc = proc;
    this.onNote = onNotification;
    const stdout = proc === null ? null : proc.stdout;
    if (stdout !== null && stdout !== undefined) {
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        this.buffer = this.buffer + chunk;
        this.drain(onNotification);
      });
      stdout.on("end", () => {
        this.closed = true;
        this.failAll("agent stdout closed");
      });
      stdout.on("error", () => {
        this.closed = true;
        this.failAll("agent stdout error");
      });
    }
  }

  // Journal transport: where outgoing lines go, and how incoming bytes and the
  // end of the stream arrive.
  attachWriter(w: (line: string) => void): void {
    this.writer = w;
  }

  feed(chunk: string): void {
    this.buffer = this.buffer + chunk;
    this.drain(this.onNote);
  }

  endOfStream(reason: string): void {
    this.closed = true;
    this.failAll(reason);
  }

  // Adoption: a request whose line is already in the journal. The response may
  // already be in the output, so the slot exists before the replay is fed.
  expect(rid: number): void {
    this.pending.set(rid, { resolved: false, response: null, resume: null });
    if (rid >= this.nextId) {
      this.nextId = rid + 1;
    }
  }

  awaitEffect(rid: number, method: string, timeoutMs: number): Effect<RpcResponse, Error> {
    const slot = this.pending.get(rid);
    if (slot === undefined) {
      return failRequest(method + " has no pending request");
    }
    return callback<RpcResponse, Error>((resume) => {
      if (slot.resolved && slot.response !== null) {
        this.pending.delete(rid);
        resume(succeed(slot.response));
        return;
      }
      slot.resume = resume;
      const timer: NodeJS.Timeout = setTimeout(() => {
        const current = this.pending.get(rid);
        if (current !== undefined && !current.resolved) {
          current.resolved = true;
          this.pending.delete(rid);
          if (current.resume !== null) {
            const r = current.resume;
            current.resume = null;
            r(failRequest(method + " timed out"));
          }
        }
      }, timeoutMs);
      timer.unref();
    });
  }

  private drain(onNotification: (n: RpcNotification) => void): void {
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      const msg = parseAgentLine(line);
      if (msg === null) {
        continue;
      }
      if (msg.response !== null) {
        const slot = this.pending.get(msg.response.id);
        if (slot !== undefined && !slot.resolved) {
          slot.resolved = true;
          slot.response = msg.response;
          if (slot.resume !== null) {
            this.pending.delete(msg.response.id);
            const resume = slot.resume;
            slot.resume = null;
            resume(succeed(msg.response));
          }
        }
      } else if (msg.notification !== null) {
        onNotification(msg.notification);
      } else if (msg.request !== null) {
        this.answer(msg.request);
      }
    }
  }

  // Every request from the agent gets an answer: an unanswered one stalls the
  // turn until the prompt timeout. We advertise no client capabilities, so
  // anything but a permission request is an unknown method.
  private answer(req: RpcRequest): void {
    try {
      if (req.method !== "session/request_permission") {
        this.send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "method not found: " + req.method } });
        return;
      }
      const already = typeof req.id === "number" && this.answered.has(req.id);
      const raw = req.params["options"] as PermissionOption[] | undefined;
      const options: PermissionOption[] = raw === undefined || raw === null ? [] : raw;
      const picked = this.cancelled ? null : choosePermission(this.permission, options);
      const outcome: Record<string, unknown> = {};
      if (picked === null) {
        outcome["outcome"] = "cancelled";
      } else {
        outcome["outcome"] = "selected";
        outcome["optionId"] = picked.optionId;
      }
      if (!already) {
        this.send({ jsonrpc: "2.0", id: req.id, result: { outcome: outcome } });
      }
      const listener = this.onPermission;
      if (listener !== null) {
        const call = req.params["toolCall"] as Record<string, unknown> | undefined;
        const title = call === undefined || call === null || typeof call["title"] !== "string" ? "" : String(call["title"]);
        const decision = picked === null ? "cancelled" : picked.kind.startsWith("allow") ? "allowed" : "rejected";
        listener({ decision: decision, title: title, replayed: already });
      }
    } catch {
      // the agent is gone; the pending prompt fails through failAll
    }
  }

  private failAll(reason: string): void {
    // oxlint-disable-next-line no-useless-spread -- copy guards deletion during iteration
    for (const key of [...this.pending.keys()]) {
      const slot = this.pending.get(key);
      if (slot !== undefined && !slot.resolved) {
        slot.resolved = true;
        this.pending.delete(key);
        if (slot.resume !== null) {
          const resume = slot.resume;
          slot.resume = null;
          resume(succeed({ id: key, result: null, error: { code: -32000, message: reason } }));
        }
      }
    }
  }

  private send(msg: Record<string, unknown>): void {
    const w = this.writer;
    if (w !== null) {
      if (this.closed) {
        throw new Error("agent stdin closed");
      }
      w(JSON.stringify(msg) + "\n");
      return;
    }
    const stdin = this.proc === null ? null : this.proc.stdin;
    if (stdin === null || stdin === undefined || this.closed) {
      throw new Error("agent stdin closed");
    }
    // EPIPE on a dead agent surfaces as an async stdin 'error' event, not as
    // a thrown write: swallow it here so an unhandled event cannot crash the
    // daemon. The client is marked closed, which fails the pending request
    // through failAll; the next send throws the typed "agent stdin closed".
    stdin.on("error", () => {
      this.closed = true;
    });
    stdin.write(JSON.stringify(msg) + "\n");
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method: method, params: params });
  }

  // request: send one JSON-RPC call and wait for its response. Effect.callback
  // replaces the hand-rolled 10ms poll loop: the response resumes the effect
  // directly, and the timeout is one timer instead of a poll that re-checks
  // the clock every 10ms.
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcResponse> {
    return runPromise(this.requestEffect(method, params, timeoutMs));
  }

  requestEffect(method: string, params: Record<string, unknown>, timeoutMs: number): Effect<RpcResponse, Error> {
    const rid = this.nextId;
    this.nextId = this.nextId + 1;
    const slot: PendingSlot = { resolved: false, response: null, resume: null };
    this.pending.set(rid, slot);
    try {
      this.send({ jsonrpc: "2.0", id: rid, method: method, params: params });
    } catch (e) {
      this.pending.delete(rid);
      return failRequest(e instanceof Error ? e.message : String(e));
    }
    return callback<RpcResponse, Error>((resume) => {
      slot.resume = resume;
      const timer: NodeJS.Timeout = setTimeout(() => {
        const current = this.pending.get(rid);
        if (current !== undefined && !current.resolved) {
          current.resolved = true;
          this.pending.delete(rid);
          if (current.resume !== null) {
            const r = current.resume;
            current.resume = null;
            r(failRequest(method + " timed out"));
          }
        }
      }, timeoutMs);
      // The timer must not keep the process alive on its own. The cast is
      // narrowed to a named interface (not an inline object type) so scriptc
      // can lower the method call.
      timer.unref();
    });
  }

  // initialize: verify the protocol handshake before any session work.
  async initialize(): Promise<void> {
    await this.initializeEffect();
  }

  // The Effect-shaped siblings of the four protocol calls. The async ones are
  // thin wrappers over these, so the daemon can drive the turn as one Effect
  // program while the tests can still await a promise.
  initializeEffect(): Effect<void, Error> {
    return this.requestEffect("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, 30000).pipe(mapResponse((r) => {
      if (r.error !== null) {
        throw new Error("initialize failed: " + r.error.message);
      }
    }));
  }

  newSessionEffect(cwd: string): Effect<string, Error> {
    return this.requestEffect("session/new", { cwd: cwd, mcpServers: [] }, 60000).pipe(mapResponse((r) => {
      if (r.error !== null || r.result === null) {
        throw new Error("session/new failed: " + (r.error === null ? "no result" : r.error.message));
      }
      return String(r.result["sessionId"]);
    }));
  }

  loadSessionEffect(sessionId: string, cwd: string): Effect<void, Error> {
    return this.requestEffect("session/load", { sessionId: sessionId, cwd: cwd, mcpServers: [] }, 60000).pipe(mapResponse((r) => {
      if (r.error !== null) {
        throw new Error("session/load failed: " + r.error.message);
      }
    }));
  }

  promptEffect(sessionId: string, text: string): Effect<string, Error> {
    return this.requestEffect("session/prompt", { sessionId: sessionId, prompt: [{ type: "text", text: text }] }, 3600000).pipe(mapResponse((r) => {
      if (r.error !== null) {
        throw new Error("session/prompt failed: " + r.error.message);
      }
      return stopReasonOf(r.result);
    }));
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
    // Best-effort notification: failures are swallowed. Permission requests that
    // arrive from here on are answered "cancelled", as the protocol requires.
    this.cancelled = true;
    try {
      this.notify("session/cancel", { sessionId: sessionId });
      return true;
    } catch {
      return false;
    }
  }
}

export interface AcpPayload {
  agent: string;
  cwd: string;
  prompt: string;
  registry: string | null;
  session: string | null;
  permission: string;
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
    session: (r["session"] === undefined || r["session"] === null ? null : String(r["session"])) || null,
    permission: r["permission"] === PERMISSION_ALLOW ? PERMISSION_ALLOW : PERMISSION_REJECT,
  };
}

export function agentPidFile(jid: number): string {
  return path.join(path.dirname(path.resolve(dbPath())), "pids", jid + ".agent");
}

export interface AcpHandle {
  // null when the keeper holds the agent: then `pid` is the only handle.
  proc: cp.ChildProcess | null;
  pid: number;
  client: AcpClient;
  jid: number;
  settled: boolean;
  done: boolean;
  exitCode: number | null;
  failure: string | null;
  sessionId: string | null;
  rejected: number;
}

// The text a session/update adds to the attempt's log: message chunks verbatim,
// one line per tool call. Everything else (thoughts, plans, progress) is left out.
export function updateText(params: Record<string, unknown>, atLineStart: boolean): string {
  const update = params["update"] as Record<string, unknown> | undefined;
  if (update === undefined || update === null) {
    return "";
  }
  const kind = update["sessionUpdate"];
  if (kind === "agent_message_chunk") {
    const content = update["content"] as Record<string, unknown> | undefined;
    if (content === undefined || content === null || typeof content["text"] !== "string") {
      return "";
    }
    return String(content["text"]);
  }
  if (kind === "tool_call" && typeof update["title"] === "string") {
    return (atLineStart ? "" : "\n") + "[tool] " + String(update["title"]) + "\n";
  }
  return "";
}

// startAcpJob: the daemon-side lane entry. Spawns the agent synchronously
// (detached, own process group, stdin/stdout pipes), persists the pid in
// <db-dir>/pids/<jid>.agent, then runs initialize -> session/new|session/load ->
// session/prompt in the background. The sessionId is persisted into the job
// payload the moment it exists (q.setSession) so a restarted dispatcher resumes
// the SAME session via session/load. Completion is the prompt response
// (stopReason); `settled` flips when the turn ends. Both descriptors are owned
// here: they are closed on every path, including a throw.
export function startAcpJob(
  db: Database,
  jid: number,
  owner: string,
  payload: AcpPayload,
  jobEnv: Record<string, string>,
  logs: { stdoutFd: number; stderrFd: number } | null = null,
): AcpHandle {
  let cmd: string[];
  try {
    cmd = resolveAgentCommand(payload.agent, payload.registry);
    if (!fs.existsSync(payload.cwd)) {
      throw new Error("working directory does not exist: " + payload.cwd);
    }
    const missing = missingCommand(payload.agent, cmd[0]);
    if (missing !== null) {
      throw new Error("acp agent " + payload.agent + ": " + missing);
    }
  } catch (e) {
    closeLogs(logs);
    throw e;
  }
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
    logs === null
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
          stdio: ["pipe", "pipe", logs.stderrFd],
        });
  // Attached before the pid check: a failed spawn still emits 'error' on the
  // next tick, and an unhandled one crashes the daemon.
  proc.on("error", (_err: Error) => {});
  if (proc.pid === undefined || proc.pid === null) {
    closeLogs(logs);
    throw new Error("acp agent spawn failed: " + cmd[0]);
  }
  if (logs !== null) {
    // The parent's copy closes right after the spawn; the child holds its own.
    fs.closeSync(logs.stderrFd);
  }
  try {
    fs.writeFileSync(pidfile, String(proc.pid) + "\n");
  } catch {
    // the pidfile is best-effort for the reaper
  }
  q.setProc(db, jid, owner, proc.pid);
  // Output is recorded only once the prompt is sent: session/load replays the
  // earlier turns as updates, and those are already in an earlier attempt's log.
  let capturing = false;
  let atLineStart = true;
  const client = new AcpClient(proc, (n) => {
    if (!capturing || logs === null || n.method !== "session/update") {
      return;
    }
    const text = updateText(n.params, atLineStart);
    if (text === "") {
      return;
    }
    atLineStart = text.endsWith("\n");
    try {
      fs.writeSync(logs.stdoutFd, text);
    } catch {
      // capture is best effort, as for command jobs
    }
  });
  const handle: AcpHandle = {
    proc,
    pid: proc.pid,
    client: client,
    jid,
    settled: false,
    done: false,
    exitCode: null,
    failure: null,
    sessionId: payload.session,
    rejected: 0,
  };
  client.permission = payload.permission;
  client.onPermission = permissionRecorder(db, jid, handle);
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
          const resumed = payload.session !== null && payload.session !== "";
          if (payload.session !== null && payload.session !== "") {
            yield* handle.client.loadSessionEffect(payload.session, payload.cwd);
            handle.sessionId = payload.session;
          } else {
            const created = yield* handle.client.newSessionEffect(payload.cwd);
            handle.sessionId = created;
            q.setSession(db, jid, owner, created);
          }
          q.emit(db, jid, "acp_session", { agent: payload.agent, session: handle.sessionId, resumed: resumed });
          capturing = true;
          return yield* handle.client.promptEffect(handle.sessionId === null ? "" : handle.sessionId, payload.prompt);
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
      capturing = false;
      if (logs !== null) {
        try {
          fs.closeSync(logs.stdoutFd);
        } catch {
          // already closed
        }
      }
      handle.settled = true;
      releaseAgent(proc, pidfile);
    }
  };
  void drive();
  return handle;
}

function closeLogs(logs: { stdoutFd: number; stderrFd: number } | null): void {
  if (logs !== null) {
    fs.closeSync(logs.stdoutFd);
    fs.closeSync(logs.stderrFd);
  }
}

// The outcome recorded on the job: the failure, plus a note when permission
// requests were refused, because that is the usual reason an unattended agent
// finishes without doing the work.
// The permission callback shared by the direct and the keeper-backed lanes.
export function permissionRecorder(db: Database, jid: number, handle: AcpHandle): (d: PermissionDecision) => void {
  return (d: PermissionDecision) => {
    if (d.decision === "rejected") {
      handle.rejected = handle.rejected + 1;
    }
    if (d.replayed) {
      return;
    }
    try {
      q.emit(db, jid, "permission", { decision: d.decision, title: d.title.slice(0, 120) });
    } catch {
      // a busy database must not take the daemon down from a stream callback
    }
  };
}

export function acpOutcomeNote(h: AcpHandle): string | null {
  if (h.rejected === 0) {
    return h.failure;
  }
  const note = String(h.rejected) + " permission request(s) rejected; enqueue with --permission allow to grant them";
  return h.failure === null ? note : h.failure + "; " + note;
}

export interface AgentCheck {
  v: number;
  agent: string;
  ok: boolean;
  command: string;
  protocolVersion: number | null;
  loadSession: boolean | null;
  error: string | null;
}

// `coordinate acp check`: start the agent and run initialize only. No session is
// created and no prompt is sent, so nothing is billed.
export async function checkAgent(name: string, registry: string | null): Promise<AgentCheck> {
  const report: AgentCheck = { v: 1, agent: name, ok: false, command: "", protocolVersion: null, loadSession: null, error: null };
  let cmd: string[];
  try {
    cmd = resolveAgentCommand(name, registry);
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
    return report;
  }
  report.command = cmd.join(" ");
  const missing = missingCommand(name, cmd[0]);
  if (missing !== null) {
    report.error = missing;
    return report;
  }
  const proc = cp.spawn(cmd[0], cmd.slice(1), { detached: true, stdio: ["pipe", "pipe", "inherit"] });
  proc.on("error", (_err: Error) => {});
  if (proc.pid === undefined || proc.pid === null) {
    report.error = "spawn failed: " + cmd[0];
    return report;
  }
  const client = new AcpClient(proc, (_n) => {});
  try {
    const r = await client.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, 30000);
    if (r.error !== null) {
      report.error = "initialize failed: " + r.error.message;
    } else if (r.result !== null) {
      report.ok = true;
      const version = r.result["protocolVersion"];
      report.protocolVersion = typeof version === "number" ? version : null;
      const caps = r.result["agentCapabilities"] as Record<string, unknown> | undefined;
      report.loadSession = caps === undefined || caps === null ? false : caps["loadSession"] === true;
    }
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
  }
  releaseAgent(proc, "");
  return report;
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
  if (pidfile === "") {
    return;
  }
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
