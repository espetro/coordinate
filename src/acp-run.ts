// The keeper-backed ACP lane. The agent is started and held by the keeper, and
// the JSON-RPC stream travels through the run's journal files (runs.ts), so a
// daemon that restarts can read the same journal and carry on with the same
// turn instead of redoing it. The direct lane in acp.ts stays as the fallback
// when no keeper can be started.

import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import { missingCommand, resolveAgentCommand } from "./agents.ts";
import type { AcpHandle, AcpPayload } from "./acp.ts";
import { AcpClient, parseAgentLine, permissionRecorder, stopReasonOf, updateText } from "./acp.ts";
import type { SpawnSpec } from "./runs.ts";
import {
  JournalReader,
  RUNS_CONTRACT,
  keeperAlive,
  pidAlive,
  appendTo,
  ensureKeeper,
  readExit,
  readStarted,
  removeRunDir,
  runDir,
  writeSpawn,
} from "./runs.ts";
import { fail, flatMap, gen, runPromise, scoped, sleep, succeed } from "effect/Effect";
import type { Effect } from "effect/Effect";
import { millis as durationMillis } from "effect/Duration";

export interface RunLogs {
  stdoutFd: number;
  stdoutPath: string;
  stderrPath: string;
}

const START_WAIT_MS = 15000;
const PUMP_MS = 25;

function closeStdout(logs: RunLogs | null): void {
  if (logs !== null) {
    try {
      fs.closeSync(logs.stdoutFd);
    } catch {
      // already closed
    }
  }
}

// Reads the journal the keeper writes and hands it to the client. When the
// keeper has recorded the exit and everything before it has been read, the
// stream is over.
function startPump(handle: AcpHandle, dir: string, reader: JournalReader): ReturnType<typeof setInterval> {
  let ended = false;
  let ticks = 0;
  const timer = setInterval(() => {
    if (ended) {
      return;
    }
    ticks = ticks + 1;
    const text = reader.read();
    if (text !== "") {
      handle.client.feed(text);
      return;
    }
    const ex = readExit(dir);
    if (ex !== null) {
      ended = true;
      handle.exitCode = ex.code;
      handle.client.endOfStream(ex.error === null ? "agent exited" : "agent failed to start: " + ex.error);
    } else if (ticks % 40 === 0 && handle.pid > 1 && !pidAlive(handle.pid) && keeperAlive() === null) {
      // The keeper died with the agent: nobody will write the exit record.
      ended = true;
      handle.client.endOfStream("the keeper and the agent are gone");
    }
  }, PUMP_MS);
  return timer;
}

function releaseRun(handle: AcpHandle, timer: ReturnType<typeof setInterval>, logs: RunLogs | null): void {
  clearInterval(timer);
  closeStdout(logs);
  if (handle.pid > 1) {
    try {
      process.kill(-handle.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

function newHandle(jid: number, sessionId: string | null): AcpHandle {
  return {
    proc: null,
    pid: 0,
    client: new AcpClient(null, (_n) => {}),
    jid,
    settled: false,
    done: false,
    exitCode: null,
    failure: null,
    sessionId,
    rejected: 0,
  };
}

// A capture function for the attempt's stdout log, shared by start and adopt.
class Capture {
  on = false;
  atLineStart = true;
  fd: number;

  constructor(fd: number) {
    this.fd = fd;
  }

  note(method: string, params: Record<string, unknown>): void {
    if (!this.on || this.fd < 0 || method !== "session/update") {
      return;
    }
    const text = updateText(params, this.atLineStart);
    if (text === "") {
      return;
    }
    this.atLineStart = text.endsWith("\n");
    try {
      fs.writeSync(this.fd, text);
    } catch {
      // capture is best effort, as for command jobs
    }
  }
}

function pidOf(dir: string): Effect<number, Error> {
  return gen(function* () {
    const end = Date.now() + START_WAIT_MS;
    for (;;) {
      const s = readStarted(dir);
      if (s !== null) {
        if (s.error !== null || s.pid <= 1) {
          return yield* fail(new Error("agent did not start: " + (s.error === null ? "no pid" : s.error)));
        }
        return s.pid;
      }
      if (Date.now() > end) {
        return yield* fail(new Error("the keeper did not start the agent"));
      }
      yield* sleep(durationMillis(25));
    }
  });
}

// Start a job's agent through the keeper. Throws when the agent cannot be
// resolved or no keeper can be started, so the caller can use the direct lane.
export function startAcpViaKeeper(
  db: Database,
  jid: number,
  attempt: number,
  owner: string,
  payload: AcpPayload,
  jobEnv: Record<string, string>,
  logs: RunLogs | null,
): AcpHandle {
  const cmd = resolveAgentCommand(payload.agent, payload.registry);
  if (!fs.existsSync(payload.cwd)) {
    throw new Error("working directory does not exist: " + payload.cwd);
  }
  const missing = missingCommand(payload.agent, cmd[0]);
  if (missing !== null) {
    throw new Error("acp agent " + payload.agent + ": " + missing);
  }
  if (!ensureKeeper()) {
    throw new Error("keeper unavailable");
  }
  const dir = runDir(jid, attempt);
  removeRunDir(dir);
  const spec: SpawnSpec = {
    v: RUNS_CONTRACT,
    mode: "acp",
    argv: cmd,
    shell: "",
    cwd: payload.cwd,
    env: jobEnv,
    stdoutPath: null,
    stderrPath: logs === null ? null : logs.stderrPath,
  };
  writeSpawn(dir, spec);
  const handle = newHandle(jid, payload.session);
  const cap = new Capture(logs === null ? -1 : logs.stdoutFd);
  handle.client = new AcpClient(null, (n) => cap.note(n.method, n.params));
  handle.client.attachWriter((line: string) => appendTo(path.join(dir, "in.ndjson"), line));
  handle.client.permission = payload.permission;
  handle.client.onPermission = permissionRecorder(db, jid, handle);
  const timer = startPump(handle, dir, new JournalReader(path.join(dir, "out.ndjson")));
  const drive = async (): Promise<void> => {
    const program = scoped(
      gen(function* () {
        const pid = yield* pidOf(dir);
        handle.pid = pid;
        q.setProc(db, jid, owner, pid);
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
          q.emit(db, jid, "acp_session", { agent: payload.agent, session: handle.sessionId, resumed: resumed, keeper: true });
          cap.on = true;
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
      cap.on = false;
      handle.settled = true;
      releaseRun(handle, timer, logs);
    }
  };
  void drive();
  return handle;
}

interface InJournal {
  sessionReq: number | null;
  promptReq: number | null;
  sessionId: string | null;
  answered: Set<number>;
}

// What the previous daemon already sent: the requests (to find the prompt) and
// the answers to the agent's own requests (so they are not sent twice).
function readInput(dir: string): InJournal {
  const out: InJournal = { sessionReq: null, promptReq: null, sessionId: null, answered: new Set<number>() };
  let text = "";
  try {
    text = fs.readFileSync(path.join(dir, "in.ndjson"), "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const id = m["id"];
    if (typeof id !== "number") {
      continue;
    }
    const method = m["method"];
    if (typeof method === "string") {
      if (method === "session/new" || method === "session/load") {
        out.sessionReq = id;
      } else if (method === "session/prompt") {
        out.promptReq = id;
        const params = m["params"] as Record<string, unknown> | undefined;
        if (params !== undefined && params !== null && typeof params["sessionId"] === "string") {
          out.sessionId = String(params["sessionId"]);
        }
      }
    } else {
      out.answered.add(id);
    }
  }
  return out;
}

// Take over a run the previous daemon started: rebuild the client from the
// journal and wait for the same prompt's response. Returns null when the run
// cannot be taken over (the handshake had not reached the prompt), and the
// caller then treats the job as interrupted.
export function adoptAcpRun(
  db: Database,
  jid: number,
  attempt: number,
  owner: string,
  payload: AcpPayload,
  stdoutPath: string,
): AcpHandle | null {
  const dir = runDir(jid, attempt);
  const started = readStarted(dir);
  if (started === null || started.pid <= 1) {
    return null;
  }
  const input = readInput(dir);
  if (input.promptReq === null || input.sessionId === null) {
    return null;
  }
  const promptReq = input.promptReq;
  let fd = -1;
  try {
    fd = fs.openSync(stdoutPath, "w");
  } catch {
    fd = -1;
  }
  const logs: RunLogs | null = fd < 0 ? null : { stdoutFd: fd, stdoutPath: stdoutPath, stderrPath: "" };
  const handle = newHandle(jid, input.sessionId);
  handle.pid = started.pid;
  const cap = new Capture(fd);
  handle.client = new AcpClient(null, (n) => cap.note(n.method, n.params));
  handle.client.attachWriter((line: string) => appendTo(path.join(dir, "in.ndjson"), line));
  handle.client.permission = payload.permission;
  handle.client.onPermission = permissionRecorder(db, jid, handle);
  handle.client.answered = input.answered;
  handle.client.expect(promptReq);
  // Replay the output: nothing is captured until the response to the session
  // request, because session/load replays old turns as updates. From there on
  // the log is rebuilt from scratch, since the old daemon's copy may be short.
  const reader = new JournalReader(path.join(dir, "out.ndjson"));
  const text = reader.read();
  let head = text;
  let tail = "";
  if (input.sessionReq !== null) {
    let at = 0;
    for (const line of text.split("\n")) {
      const next = at + line.length + 1;
      const msg = parseAgentLine(line);
      if (msg !== null && msg.response !== null && msg.response.id === input.sessionReq) {
        head = text.slice(0, next);
        tail = text.slice(next);
        break;
      }
      at = next;
    }
  }
  handle.client.feed(head);
  cap.on = true;
  handle.client.feed(tail);
  const timer = startPump(handle, dir, reader);
  q.emit(db, jid, "run_adopted", { pid: started.pid, attempt: attempt, owner: owner });
  const drive = async (): Promise<void> => {
    const program = scoped(
      gen(function* () {
        const stop = yield* flatMap(handle.client.awaitEffect(promptReq, "session/prompt", 3600000), (r) =>
          r.error !== null ? fail(new Error("session/prompt failed: " + r.error.message)) : succeed(stopReasonOf(r.result)),
        );
        handle.done = true;
        handle.failure = stop === "end_turn" ? null : "stopReason: " + stop;
      }),
    );
    try {
      await runPromise(program);
    } catch (e) {
      handle.failure = e instanceof Error ? e.message : String(e);
    } finally {
      cap.on = false;
      handle.settled = true;
      releaseRun(handle, timer, logs);
    }
  };
  void drive();
  return handle;
}
