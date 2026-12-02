// coordinate CLI: enqueue, status, jobs, wait-on, release, cancel, lease, run,
// send, inbox, agent, logs, why, health, stats, cap, events, forward, dead,
// audit, tui, doctor, daemon, service, version, help.
// Port of src/coordinate/cli.py (cmd lane only). Argv parsing runs on
// @cutils/cli 0.8.1 (`runAsync` + `command()`); the verbs whose argparse-style
// error text or REMAINDER shape the 0.8.1 seam cannot express keep a
// hand-rolled branch, marked with an API-SWAP comment (the 0.9.0 swap makes
// them library-dispatched and deletes the local help renderer).

import * as fs from "node:fs";
import * as path from "node:path";
import { bool, command, runAsync, str, type CommandDef, type ProgramSpec } from "@cutils/cli";
import { env } from "./env.ts";
import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import { jobRecord, queryJobs, queryEvents, whyJob, health, jobLogs, fmtCost, type JobQuery, type SortKey } from "./readmodel.ts";
import { renderJobsTable } from "./format-table.ts";
import { ConfigError, defaultMaxRuntimeS, observabilityMode, parseCost, parseDurationSecs, slotLimit, validateConfig as cfgValidate } from "./config.ts";
import { printRootHelp, printVerbHelp } from "./help.ts";
import { VERBS } from "./cli-spec.ts";
import { splitRemainder, type FlagSpec } from "./remainder.ts";

function cfgMode(): string {
  try {
    return observabilityMode();
  } catch {
    return "unknown";
  }
}

function fail(msg: string): never {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

// The size of a log file, or 0 when it is gone.
function fileSizeOf(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

// A slice of a log file, from byte offset to the current end.
function readFrom(p: string, offset: number, size: number): string {
  try {
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(size - offset);
      const read = fs.readSync(fd, buf, 0, buf.length, offset);
      return buf.slice(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

// Print a captured log file to stdout, with a header naming the stream.
function printLogFile(p: string | null, stream: string): void {
  if (p === null) {
    return;
  }
  let text = "";
  try {
    text = fs.readFileSync(p, "utf8");
  } catch {
    text = "";
  }
  process.stdout.write("--- " + stream + " (" + p + ") ---\n");
  process.stdout.write(text);
  if (text !== "" && text.charAt(text.length - 1) !== "\n") {
    process.stdout.write("\n");
  }
}

function jobView(job: q.Job): Record<string, unknown> {
  // Single-job detail stays pretty-printed for human readers; the canonical
  // machine record is the v1 record from readmodel.ts (see docs/machine-schema.md).
  // Build the detail object rather than deleting `v`: the windows scriptc
  // runtime treats record fields as non-configurable, so `delete` throws there.
  const rec = jobRecord(job);
  return {
    id: rec.id,
    kind: rec.kind,
    status: rec.status,
    payload: rec.payload,
    priority: rec.priority,
    run_at: rec.run_at,
    lease_owner: rec.lease_owner,
    lease_expires_at: rec.lease_expires_at,
    waiting_on: rec.waiting_on,
    attempts: rec.attempts,
    max_attempts: rec.max_attempts,
    created_at: rec.created_at,
    max_runtime_s: rec.max_runtime_s,
    runtime_used_s: rec.runtime_used_s,
    runtime_remaining_s: rec.runtime_remaining_s,
    deadline_at: rec.deadline_at,
    deadline_in_s: rec.deadline_in_s,
    claim_at: rec.claim_at,
    outcome: rec.outcome,
    pgid: rec.pgid,
    pidfile: rec.pidfile,
  };
}

// Resolve the execution-time cap: explicit flag wins, else [defaults] max_runtime.
// 0 means unbounded; the flag value 0 explicitly disables the machine default.
function maxRuntimeS(flagValue: string | null): number {
  if (flagValue === null) {
    return defaultMaxRuntimeS();
  }
  const secs = parseDurationSecs(flagValue);
  if (secs === null) {
    fail("enqueue --max-runtime: bad duration " + JSON.stringify(flagValue) + " (use e.g. 90s, 15m, 2h)");
  }
  return secs;
}

// --run-at: a delay such as 90s, 15m, 2h, or an absolute ISO timestamp
// (with or without the Z). Returns epoch seconds, or null when absent.
function runAtSecs(flagValue: string | null): number | null {
  if (flagValue === null) {
    return null;
  }
  const t = flagValue.trim();
  if (t === "") {
    fail("enqueue --run-at: empty value");
  }
  if (/^[0-9]+(\.[0-9]+)?[smh]?$/.test(t)) {
    // a bare number is seconds, like --max-runtime; a suffix picks the unit
    const secs = parseDurationSecs(t);
    if (secs === null) {
      fail("enqueue --run-at: bad duration " + JSON.stringify(t) + " (use e.g. 90s, 15m, 2h)");
    }
    return Date.now() / 1000 + secs;
  }
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) {
    fail("enqueue --run-at: bad timestamp " + JSON.stringify(t) + " (use a delay like 15m or an ISO timestamp like 2026-11-23T18:00:00Z)");
  }
  return ms / 1000;
}

// argparse type=int parity: a non-integer exits with a clear message.
function parseIntArg(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    fail(flag + ": invalid int value: " + JSON.stringify(raw));
  }
  return n;
}

// CLI cost flags: one shared rule (finite, positive, multiple of 0.25) via
// config.parseCost, so a bad value fails with the rule text instead of
// silently joining the lease table.
function parseCostFlag(raw: string): number {
  try {
    return parseCost(raw, "--cost");
  } catch (e) {
    fail(String(e instanceof Error ? e.message : e));
  }
}

// The self id: the job whose id is in the environment, when set.
function selfJobId(): string {
  const v = env("JOB_ID");
  if (!v) {
    fail("status --self: COORDINATE_JOB_ID (or FLEET_JOB_ID) is not set");
  }
  return v;
}

// A value option's effective value: the library seeds absent value options to
// the empty string, so "" means "not given".
function optStr(o: Record<string, unknown>, key: string): string | null {
  const v = o[key];
  if (typeof v === "string" && v !== "") {
    return v;
  }
  return null;
}

// A number-valued option: absent when the flag was not given.
//
// The numeric options are declared as value options (not as the library's
// int()), because the library seeds an absent int option to 0 and that
// makes "not given" indistinguishable from "given as 0". The value stays a
// string here, so each handler keeps its own error text for a bad number.
function optNum(o: Record<string, unknown>, key: string): number | null {
  const s = optStr(o, key);
  if (s === null) {
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// A number-valued option that must be an integer. `errText` builds the
// error message from the raw value, e.g. the argparse-style
// "enqueue --priority: invalid int value: \"x\"".
function optInt(o: Record<string, unknown>, key: string, errText: (raw: string) => string): number | null {
  const s = optStr(o, key);
  if (s === null) {
    return null;
  }
  const n = Number(s);
  if (!Number.isInteger(n)) {
    fail(errText(s));
  }
  return n;
}

// A number-valued option that must be a non-negative integer.
function optCount(o: Record<string, unknown>, key: string, flag: string): number | null {
  const s = optStr(o, key);
  if (s === null) {
    return null;
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) {
    fail(flag + ": must be a non-negative integer");
  }
  return n;
}

// A repeatable value option: the library collects the occurrences into an
// array. A single string value (a non-variadic option read by mistake)
// becomes a one-element list.
function optList(o: Record<string, unknown>, key: string): string[] {
  const v = o[key];
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const item of v) {
      if (typeof item === "string" && item !== "") {
        out.push(item);
      }
    }
    return out;
  }
  const one = optStr(o, key);
  return one === null ? [] : [one];
}
// ---------------------------------------------------------------- handlers
// The handler bodies are preserved from the hand-rolled parser; only the
// flag plumbing moved to the library. Each takes the parsed opts record and
// the positional args the way the library hands them over.

function cmdEnqueue(db: Database, o: Record<string, unknown>, cmd: string[]): void {
  const cwd = optStr(o, "cwd");
  const repo = optStr(o, "repo");
  const priority = optInt(o, "priority", (raw) => "enqueue --priority: invalid int value: " + JSON.stringify(raw));
  const maxAttempts = optInt(o, "maxAttempts", (raw) => "enqueue --max-attempts: invalid int value: " + JSON.stringify(raw));
  const maxRuntime = optStr(o, "maxRuntime");
  const runAt = optStr(o, "runAt");
  const waitOn = optStr(o, "waitOn");
  const shell = o["shell"] === true;
  const slots = optList(o, "slot");
  const acp = optStr(o, "acp");
  const prompt = optStr(o, "prompt");
  const registry = optStr(o, "registry");
  const lane = optStr(o, "lane");
  if (acp !== null) {
    // ACP lane: no command remainder; the agent comes from the registry.
    if (cwd === null || prompt === null) {
      fail("enqueue --acp: --cwd and --prompt are required");
    }
    if (cmd.length > 0) {
      fail("enqueue --acp: no command expected");
    }
    const payload: q.Payload = { cmd: [], cwd: path.resolve(cwd), repo: null, slots: null, session: null };
    const r = payload as unknown as Record<string, unknown>;
    r["agent"] = acp;
    r["prompt"] = prompt;
    if (registry !== null) {
      r["registry"] = registry;
    }
    const cap = maxRuntimeS(maxRuntime);
    const jid = q.enqueue(db, payload, priority ?? 0, maxAttempts ?? 3, runAtSecs(runAt), cap > 0 ? cap : null, "acp", lane);
    if (waitOn !== null) {
      q.waitOn(db, jid, waitOn);
    }
    process.stdout.write(String(jid) + "\n");
    return;
  }
  if (cmd.length === 0) {
    fail("enqueue: no command given");
  }
  if (shell && cmd.length !== 1) {
    fail('enqueue --shell: pass the command as ONE quoted string, e.g. --shell -- \'sh -c "echo hi"\'');
  }
  const payload: q.Payload = { cmd: shell ? cmd[0] : cmd, cwd: cwd, repo: null, slots: null, session: null };
  if (repo !== null) {
    payload.repo = repo;
  }
  if (slots.length > 0) {
    payload.slots = slots;
  }
  const cap = maxRuntimeS(maxRuntime);
  const jid = q.enqueue(db, payload, priority ?? 0, maxAttempts ?? 3, runAtSecs(runAt), cap > 0 ? cap : null, "cmd", lane);
  if (waitOn !== null) {
    q.waitOn(db, jid, waitOn);
  }
  process.stdout.write(String(jid) + "\n");
}

function cmdStatus(db: Database, jidText: string | null): void {
  if (jidText !== null) {
    const job = q.getJob(db, Number(jidText));
    if (job === null) {
      fail("no job " + jidText);
    }
    process.stdout.write(JSON.stringify(jobView(job), null, 2) + "\n");
  } else {
    // Compatibility: the historical no-id rows stay tab-separated. The
    // human table lives on `jobs`; agents should use `jobs --json`.
    const rows = q.qAll(db, "SELECT id, status, attempts, max_attempts, waiting_on, payload FROM jobs ORDER BY id", []) as Record<string, unknown>[];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const cells = [r["id"], r["status"], r["attempts"], r["max_attempts"], r["waiting_on"], r["payload"]];
      const line = cells.map((v) => (v === null || v === undefined ? "" : String(v))).join("\t");
      process.stdout.write(line + "\n");
    }
  }
}

async function cmdJobs(db: Database, query: JobQuery, asJson: boolean, watch: boolean): Promise<void> {
  const emitRecords = (): void => {
    for (const rec of queryJobs(db, query)) {
      process.stdout.write(JSON.stringify(rec) + "\n");
    }
  };
  if (asJson) {
    // Machine surface: the canonical v1 NDJSON records, one per line.
    emitRecords();
  } else if (!watch) {
    // Human surface: the table is presentation only, never the contract.
    process.stdout.write(renderJobsTable(queryJobs(db, query)));
  } else {
    // Non-interactive watch: poll and repaint with plain ANSI cursor moves.
    // Scripting stays on --json; this is for a human watching a terminal.
    const repaint = (): void => {
      process.stdout.write("\x1b[H\x1b[2J");
      process.stdout.write(renderJobsTable(queryJobs(db, query)));
    };
    repaint();
    for (;;) {
      await new Promise((res) => setTimeout(res, 1000));
      repaint();
    }
  }
}

async function cmdLogs(db: Database, jidText: string, attemptFilter: number | null, follow: boolean, asJson: boolean): Promise<void> {
  const jid = Number(jidText);
  if (!Number.isInteger(jid)) {
    fail("logs: job id must be an integer");
  }
  if (q.getJob(db, jid) === null) {
    fail("no job " + jidText);
  }
  if (asJson && follow) {
    fail("logs: --json and --follow cannot be combined");
  }
  const attempts = jobLogs(db, jid);
  if (attempts.length === 0) {
    fail("job " + jidText + " has no captured output");
  }
  const selected =
    attemptFilter === null
      ? [attempts[attempts.length - 1]]
      : attempts.filter((a) => a.attempt === attemptFilter);
  if (selected.length === 0) {
    fail("job " + jidText + " has no captured attempt " + String(attemptFilter));
  }
  if (asJson) {
    for (const a of selected) {
      process.stdout.write(
        JSON.stringify({
          v: 1,
          job_id: jid,
          attempt: a.attempt,
          stdout: a.stdout,
          stderr: a.stderr,
          stdout_bytes: a.stdout_bytes,
          stderr_bytes: a.stderr_bytes,
          created_at: a.created_at,
        }) + "\n",
      );
    }
  } else {
    for (const a of selected) {
      printLogFile(a.stdout, "stdout");
      printLogFile(a.stderr, "stderr");
    }
  }
  if (follow) {
    // Tail the selected attempt's files: the same shape as `events --follow`.
    const target = selected[selected.length - 1];
    const offsets: Record<string, number> = {};
    for (const p of [target.stdout, target.stderr]) {
      if (p !== null) {
        offsets[p] = fileSizeOf(p);
      }
    }
    for (;;) {
      await new Promise((res) => setTimeout(res, 500));
      for (const p of Object.keys(offsets)) {
        const size = fileSizeOf(p);
        if (size > offsets[p]) {
          const chunk = readFrom(p, offsets[p], size);
          offsets[p] = size;
          process.stdout.write(chunk);
        }
      }
    }
  }
}

function cmdWhy(db: Database, jidText: string, asJson: boolean): void {
  const rec = whyJob(db, Number(jidText));
  if (rec === null) {
    fail("no job " + jidText);
  }
  if (asJson) {
    process.stdout.write(JSON.stringify(rec) + "\n");
  } else {
    process.stdout.write("job " + String(rec.id) + ": " + rec.state + "\n");
    process.stdout.write("  " + rec.detail + "\n");
    if (rec.blockers.length > 0) {
      for (const b of rec.blockers) {
        process.stdout.write("  blocker: " + b.reason + " (" + b.detail + ")\n");
      }
    } else {
      process.stdout.write("  blocker: none\n");
    }
    if (rec.next !== null) {
      process.stdout.write("  next: " + rec.next + "\n");
    }
    for (const a of rec.logs) {
      process.stdout.write(
        "  attempt " +
          String(a.attempt) +
          ": stdout " +
          (a.stdout === null ? "none" : a.stdout + " (" + String(a.stdout_bytes) + " bytes)") +
          ", stderr " +
          (a.stderr === null ? "none" : a.stderr + " (" + String(a.stderr_bytes) + " bytes)") +
          "\n",
      );
    }
  }
}

function cmdHealth(db: Database, asJson: boolean): void {
  const rec = health(db);
  if (asJson) {
    process.stdout.write(JSON.stringify(rec) + "\n");
  } else {
    process.stdout.write(
      "machine " +
        rec.machine +
        "  daemon " +
        (rec.daemon.running ? "up (pid " + String(rec.daemon.pid) + ")" : "not running") +
        "\n",
    );
    process.stdout.write(
      "queued " +
        String(rec.queued) +
        "  running " +
        String(rec.running) +
        "  waiting " +
        String(rec.waiting) +
        "  done " +
        String(rec.done) +
        "  failed " +
        String(rec.failed) +
        "  dead " +
        String(rec.dead) +
        "  timed_out " +
        String(rec.timed_out) +
        "\n",
    );
    process.stdout.write(
      "caps: machine " + String(rec.machine_cap) + ", repo " + String(rec.repo_cap) + "\n",
    );
    for (const s of rec.slots) {
      process.stdout.write("slot " + s.key + ": " + fmtCost(s.cost) + "/" + fmtCost(s.limit) + "\n");
    }
  }
}

async function cmdRun(db: Database, o: Record<string, unknown>, cmd: string[]): Promise<void> {
  const waitDur: string | null = optStr(o, "wait");
  const forceKey: string | null = optStr(o, "key");
  const costRaw: string | null = optStr(o, "cost");
  const failFast = o["failFast"] === true;
  const seatLabel: string | null = optStr(o, "label");
  const shellStr: string | null = optStr(o, "shell");
  if (shellStr === null && cmd.length === 0) {
    fail("run: no command given (use -- cmd... or --shell 'cmd...')");
  }
  const tc = await import("./toolclass.ts");
  let argv0: string | null = null;
  if (shellStr !== null) {
    const toks = tc.shlexSplit(shellStr);
    argv0 = toks === null || toks.length === 0 ? null : toks[0];
  } else {
    argv0 = cmd[0];
  }
  let key: string | null = forceKey;
  let cost: number;
  if (costRaw !== null) {
    cost = parseCostFlag(costRaw);
  } else {
    cost = 1;
  }
  if (key === null && argv0 !== null) {
    const resolved = tc.which(argv0);
    const m = tc.matchToolClass(resolved === null ? argv0 : resolved);
    if (m !== null) {
      key = tc.toolSlotKey(m.cls, tc.projectKey(null));
      if (costRaw === null) {
        cost = m.cost;
      }
    }
  }
  const runChild = async (): Promise<number> => {
    const cp = await import("node:child_process");
    const proc =
      shellStr !== null
        ? cp.spawn(process.platform === "win32" ? "cmd.exe" : "/bin/sh", [process.platform === "win32" ? "/c" : "-c", shellStr], { stdio: "inherit" })
        : cp.spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
    return await new Promise((resolve) => {
      proc.on("error", (err: Error) => {
        process.stderr.write("coordinate run: spawn failed: " + err.message + "\n");
        resolve(127);
      });
      proc.on("exit", (code: number | null) => {
        resolve(code === null ? 1 : code);
      });
    });
  };
  if (key === null) {
    // not a heavy tool: transparent passthrough, no lease round-trip (D4)
    process.exit(await runChild());
  }
  const { slotLimit } = await import("./config.ts");
  // Machine keys follow the machine cap, other keys the static slot table.
  const limit = key.startsWith("machine:") ? q.leaseLimit(db, key) : slotLimit(key);
  if (cost > limit) {
    process.stderr.write(JSON.stringify({ error: "ungrantable", key, cost, limit }) + "\n");
    process.exit(4);
  }
  const owner = "pid:" + process.pid;
  q.registerEntity(db, owner, "process", null);
  let grantId: string | null = q.acquireLease(db, key, owner, cost);
  if (grantId === null && failFast) {
    process.stderr.write(
      JSON.stringify({ error: "seat_unavailable", key, cost, label: seatLabel }) + "\n",
    );
    process.exit(4);
  }
  if (grantId === null) {
    let deadlineAt: number | null = null;
    if (waitDur !== null) {
      const secs = parseDurationSecs(waitDur);
      if (secs === null || secs <= 0) {
        fail("run --wait: bad duration " + JSON.stringify(waitDur));
      }
      deadlineAt = Date.now() / 1000 + secs;
    } else {
      // runs must eventually run: default to an unbounded wait, since the
      // whole point of the wrapper is that the tool does start at some point
      deadlineAt = null;
    }
    const waitId = q.enqueueWait(db, key, owner, cost, deadlineAt);
    process.stderr.write("coordinate run: waiting for " + key + " (wait " + waitId + ")\n");
    for (;;) {
      await new Promise((res) => setTimeout(res, 150));
      {
        using _tx = q.writeTx(db);
        q.maintainLeases(db, [key]);
      }
      const w = q.getWait(db, waitId);
      if (w === null) {
        process.exit(4);
      }
      if (w.state === "granted" && w.grant_id !== null) {
        grantId = w.grant_id;
        break;
      }
      if (w.state === "expired") {
        process.stderr.write(JSON.stringify({ error: "timeout", key, wait_id: waitId }) + "\n");
        process.exit(3);
      }
      if (w.state === "cancelled") {
        process.stderr.write(JSON.stringify({ error: "cancelled", key, wait_id: waitId }) + "\n");
        process.exit(4);
      }
    }
  }
  // babysit: refresh the grant while the tool runs so a long suite never
  // loses its units to the TTL; release on exit, whatever the code.
  const refresh = setInterval(() => {
    if (grantId !== null) {
      q.refreshLease(db, grantId);
    }
  }, Math.max(1000, Math.floor((q.LEASE_S * 1000) / 3)));
  const code = await runChild();
  clearInterval(refresh);
  if (grantId !== null) {
    q.releaseLease(db, grantId);
  }
  process.exit(code);
}

function cmdSend(db: Database, owner: string, text: string, o: Record<string, unknown>): void {
  const kindOpt = optStr(o, "kind");
  const kind = kindOpt !== null ? kindOpt : "message";
  const dedupe: string | null = optStr(o, "dedupe");
  const from: string | null = optStr(o, "from");
  const at: string | null = optStr(o, "at");
  const id = q.sendMessage(db, owner, kind, { text }, from, dedupe, runAtSecs(at));
  if (id === null) {
    process.stderr.write(JSON.stringify({ error: "dedupe", detail: "a message with this dedupe key already exists" }) + "\n");
    process.exit(4);
  }
  process.stdout.write(String(id) + "\n");
}

async function cmdInbox(db: Database, owner: string, o: Record<string, unknown>): Promise<void> {
  const peek = o["peek"] === true;
  const includeFuture = o["all"] === true;
  const followInbox = o["follow"] === true;
  const seen: Record<number, boolean> = {};
  const printMsgs = (): void => {
    const msgs = q.inboxMessages(db, owner, !peek, includeFuture);
    for (const m of msgs) {
      if (seen[m.id] === true) {
        continue;
      }
      seen[m.id] = true;
      process.stdout.write(JSON.stringify({ ...m, payload: JSON.parse(m.payload) }) + "\n");
    }
  };
  printMsgs();
  // oxlint-disable-next-line no-unmodified-loop-condition -- follow mode is an intentional forever-loop ended by signals
  while (followInbox) {
    await new Promise((res) => setTimeout(res, 300));
    printMsgs();
  }
}

async function cmdEvents(db: Database, o: Record<string, unknown>): Promise<void> {
  const follow = o["follow"] === true;
  const since = optNum(o, "since");
  let last = since === null ? 0 : since;
  const jobFilter = optNum(o, "job");
  const kindsRaw = optStr(o, "kind");
  const search = optStr(o, "search");
  const printRows = (rows: { id: number; ts: number; job_id: number | null; kind: string; data: string }[]) => {
    for (const r of rows) {
      last = r.id;
      const line = { id: r.id, ts: r.ts, job_id: r.job_id, kind: r.kind, data: r.data ? JSON.parse(r.data) : {} };
      process.stdout.write(JSON.stringify(line) + "\n");
    }
  };
  const fetchRows = (): { id: number; ts: number; job_id: number | null; kind: string; data: string }[] => {
    const recs = queryEvents(db, { job: jobFilter, kind: kindsRaw === null ? null : kindsRaw.split(",").map((s) => s.trim()).filter((s) => s !== ""), sinceId: last, search: search });
    return recs.map((rec) => ({ id: rec.id, ts: rec.ts, job_id: rec.job_id, kind: rec.kind, data: JSON.stringify(rec.data) }));
  };
  printRows(fetchRows());
  // oxlint-disable-next-line no-unmodified-loop-condition -- follow mode is an intentional forever-loop ended by signals
  while (follow) {
    printRows(fetchRows());
    await new Promise((res) => setTimeout(res, 500));
  }
}

async function cmdForward(o: Record<string, unknown>): Promise<void> {
  const { forward } = await import("./forwarder.ts");
  const opts: import("./forwarder.ts").ForwardOpts = { exec: "", since: null };
  const v = (key: string): string | null => optStr(o, key);
  if (v("exec") !== null) {
    opts.exec = v("exec") as string;
  }
  if (v("machine") !== null) {
    opts.machine = v("machine") as string;
  }
  const interval = optNum(o, "interval");
  if (interval !== null) {
    opts.interval = interval;
  }
  if (v("cursor") !== null) {
    opts.cursor = v("cursor") as string;
  }
  const since = optNum(o, "since");
  if (since !== null) {
    opts.since = since;
  }
  if (v("kinds") !== null) {
    opts.kinds = v("kinds") as string;
  }
  if (o["once"] === true) {
    opts.once = true;
  }
  if (o["verbose"] === true) {
    opts.verbose = true;
  }
  if (!opts.exec) {
    fail("forward: --exec is required");
  }
  await forward(opts);
}

async function cmdTui(db: Database): Promise<void> {
  // The interactive triage surface. It must never emit escape sequences into
  // a pipe: without a TTY on stdout fail with a clear message instead.
  if (process.stdout.isTTY !== true) {
    fail("tui: stdout is not a terminal; use coordinate jobs (or jobs --json) instead");
  }
  const { tuiHooks, runTui } = await import("./tui.ts");
  let hooks;
  try {
    hooks = tuiHooks();
  } catch (e) {
    if (e instanceof ConfigError) {
      fail("coordinate: " + e.message);
    }
    throw e;
  }
  runTui(db, hooks);
}

async function cmdAudit(db: Database, asJson: boolean, driftOnly: boolean): Promise<void> {
  // Ground truth on which resident sessions coordinate admitted. Report-only:
  // it never signals a process and never changes a lease (design section 5).
  const { classify, driftRows, listProcs, summarize } = await import("./audit.ts");
  const procs = listProcs();
  const groups = q.jobProcessGroups(db);
  const leases = q.listLeases(db);
  const rows = classify({
    procs,
    leaseOwners: leases.map((l) => ({ owner: l.owner_id, key: l.key })),
    runningJobs: groups.running,
    parkedJobs: groups.parked,
    nowPid: process.pid,
  });
  const drift = driftRows(rows);
  if (asJson) {
    const shown = driftOnly ? drift : rows;
    for (const r of shown) {
      process.stdout.write(JSON.stringify(r) + "\n");
    }
    process.stdout.write(JSON.stringify({ summary: summarize(rows), drift: drift.length, mode: cfgMode() }) + "\n");
  } else {
    const shown = driftOnly ? drift : rows;
    for (const r of shown) {
      process.stdout.write(
        String(r.pid).padStart(7) + "  " + r.cls.padEnd(12) + "  " + (r.argv0.split("/").pop() || r.argv0).padEnd(12) + "  " + r.detail + "\n",
      );
    }
    const s = summarize(rows);
    process.stdout.write(
      "\nqueued " + String(s["queued"]) + "  seated " + String(s["seated"]) + "  parked " + String(s["parked"]) +
        "  unseated-t3 " + String(s["unseated-t3"]) + "  ad-hoc " + String(s["ad-hoc"]) + "\n",
    );
    if (drift.length > 0) {
      process.stdout.write("drift: " + String(drift.length) + " session(s) nobody admitted\n");
    }
  }
}

// A sub-verb handler shape: the parsed opts plus the tokens after the sub
// verb (some sub-verbs keep bespoke parsing, see the API-SWAP notes).
type Sub = (db: Database, o: Record<string, unknown>, rest: string[]) => void | Promise<void>;

// ---------------------------------------------------------------- dispatch
// The library owns the verb seam: every command node below declares its
// options and args, and `runAsync` picks the node, parses the flags and
// dispatches. The handlers keep the historical output, error text and exit
// codes.

function asRecord(o: unknown): Record<string, unknown> {
  return o as Record<string, unknown>;
}

// The list value of a `--status a,b` / `--kind a,b` option.
function parseList(v: string | null): string[] | null {
  if (v === null) {
    return null;
  }
  const out: string[] = [];
  for (const s of v.split(",")) {
    const t = s.trim();
    if (t !== "") {
      out.push(t);
    }
  }
  return out;
}

// The sort key of `--sort`, validated against the read model's keys.
function parseSortKey(v: string): SortKey {
  if (["id", "created", "priority", "status", "runtime"].indexOf(v) === -1) {
    fail("jobs --sort: must be one of id, created, priority, status, runtime");
  }
  return v as SortKey;
}

// `cap show` and `cap set` share the same summary payload.
function capSnapshot(db: Database): Record<string, unknown> {
  const running = (q.qAll(db, "SELECT COUNT(*) AS c FROM jobs WHERE status='running'", []) as { c: number }[])[0].c;
  return {
    machine_cap: q.machineCap(db),
    repo_cap: q.repoCap(db),
    running: running,
    // The daemon records its machine name in the queue DB on claim, so
    // this reports the daemon's identity even when this CLI process has
    // no COORDINATE_MACHINE in its env (e.g. over ssh). The CLI's own
    // name is only a fallback for a queue no daemon has claimed yet.
    machine: q.recordedMachine(db) ?? q.MACHINE,
  };
}

// --- the command tree -----------------------------------------------------
// Every node's options mirror the historical flags. Value options seed to
// "" and flags to false (the library's zero-value convention), so each
// handler reads them through optStr()/=== true.

function buildCommands(): Record<string, CommandDef> {
  const cmds: Record<string, CommandDef> = {};

  cmds["enqueue"] = command("adds a job and prints its id", {
    // optional: an --acp job carries no command; the handler validates.
    args: [{ name: "command", optional: true, variadic: true, description: "the command to run, after --" }],
    options: {
      cwd: str({ description: "working directory for the job", metavar: "DIR" }),
      repo: str({ description: "per-repo cap key", metavar: "KEY" }),
      // The numeric options are value options, not int(): the library seeds
      // an absent int option to 0, and "not given" must differ from "0".
      priority: str({ default: "0", description: "higher numbers claim first", metavar: "N" }),
      "max-attempts": str({ default: "3", description: "starts allowed after lease expiries", metavar: "N" }),
      "max-runtime": str({ description: "execution-time cap, e.g. 15m, 2h, 90s (0 = unbounded)", metavar: "DUR" }),
      "run-at": str({ description: "earliest start, a delay or an ISO timestamp", metavar: "WHEN" }),
      "wait-on": str({ description: "park the job immediately on this event id", metavar: "EVENT" }),
      // A repeatable value option: --slot tool:vitest --slot tool:tsc
      // accumulates into an array (the library's variadic option spec).
      slot: { variadic: true, schema: str().schema, description: "extra tool-level slot key (repeatable)", metavar: "KEY" },
      lane: str({ description: "budget lane to claim", metavar: "NAME" }),
      registry: str({ description: "agent registry to resolve --acp against", metavar: "NAME" }),
      acp: str({ description: "enqueue an acp agent-session job instead of a command", metavar: "AGENT" }),
      prompt: str({ description: "the agent prompt, for --acp jobs", metavar: "TEXT" }),
      shell: bool({ description: "cmd is ONE string, stored and run verbatim via sh -c" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      const opts = asRecord(o);
      // The command tokens were split off before the library saw the argv.
      // API-SWAP (0.9: ArgSpec.remainder): the library's remainder spec
      // hands them over as the args slot and this lookup disappears.
      const cmd = remainderCmds["enqueue"] ?? [];
      cfgValidate();
      cmdEnqueue(q.connect(), opts, cmd);
    },
  }) as unknown as CommandDef;

  cmds["status"] = command("shows one job as JSON, or every job as rows", {
    args: [{ name: "id", optional: true, description: "job id" }],
    options: { self: bool({ description: "the job whose id is in COORDINATE_JOB_ID" }) },
    handler: (o: unknown, a: unknown[]) => {
      const opts = asRecord(o);
      const args = a as (string | null)[];
      let jidText: string | null = args.length > 0 ? args[0] : null;
      if (opts["self"] === true) {
        jidText = selfJobId();
      }
      cmdStatus(q.connect(), jidText);
    },
  }) as unknown as CommandDef;

  cmds["jobs"] = command("lists jobs as a human table, or v1 machine records with --json", {
    options: {
      status: str({ description: "filter by status list", metavar: "a,b" }),
      kind: str({ description: "filter by job kind list", metavar: "a,b" }),
      search: str({ description: "substring search over metadata", metavar: "TEXT" }),
      sort: str({ description: "one of id, created, priority, status, runtime", metavar: "KEY" }),
      asc: bool({ description: "ascending sort" }),
      desc: bool({ description: "descending sort (default)" }),
      limit: str({ description: "cap the number of rows", metavar: "N" }),
      json: bool({ description: "one v1 job JSON object per line" }),
      watch: bool({ description: "repaint the human table every second" }),
    },
    handler: (o: unknown) => {
      const opts = asRecord(o);
      const query: JobQuery = { sort: "id", asc: false };
      const status = parseList(optStr(opts, "status"));
      if (status !== null) {
        query.status = status;
      }
      const kind = parseList(optStr(opts, "kind"));
      if (kind !== null) {
        query.kind = kind;
      }
      const search = optStr(opts, "search");
      if (search !== null) {
        query.search = search;
      }
      const sortRaw = optStr(opts, "sort");
      if (sortRaw !== null) {
        query.sort = parseSortKey(sortRaw);
      }
      if (opts["asc"] === true) {
        query.asc = true;
      }
      if (opts["desc"] === true) {
        query.asc = false;
      }
      const limit = optCount(opts, "limit", "jobs --limit");
      if (limit !== null) {
        query.limit = limit;
      }
      const asJson = opts["json"] === true;
      const watch = opts["watch"] === true;
      if (asJson && watch) {
        fail("jobs: --json and --watch cannot be combined");
      }
      return cmdJobs(q.connect(), query, asJson, watch);
    },
  }) as unknown as CommandDef;

  cmds["run"] = command("runs a command under a tool lease", {
    // optional: --shell 'cmd' replaces the command; the handler validates.
    args: [{ name: "command", optional: true, variadic: true, description: "the command to run, after --" }],
    options: {
      wait: str({ description: "how long to queue for the lease before giving up", metavar: "DUR" }),
      key: str({ description: "force the lease key instead of classifying the command", metavar: "KEY" }),
      cost: str({ description: "lease units to take (default: the tool class cost or 1)", metavar: "N" }),
      "fail-fast": bool({ description: "refuse instead of queueing when the slot is full" }),
      label: str({ description: "seat label recorded with the lease", metavar: "TEXT" }),
      shell: str({ description: "run ONE string via sh -c", metavar: "CMD" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      // The command tokens were split off before the library saw the argv.
      // API-SWAP (0.9: ArgSpec.remainder): the library's remainder spec
      // hands them over as the args slot and this lookup disappears.
      const cmd = remainderCmds["run"] ?? [];
      return cmdRun(q.connect(), asRecord(o), cmd);
    },
  }) as unknown as CommandDef;

  cmds["wait-on"] = command("parks a job until an event is released", {
    args: [{ name: "id", description: "job id" }, { name: "event", description: "event id to wait on" }],
    handler: (o: unknown, a: unknown[]) => {
      const args = a as string[];
      const ok = q.waitOn(q.connect(), Number(args[0]), args[1]);
      if (!ok) {
        fail("job " + args[0] + " not parkable");
      }
    },
  }) as unknown as CommandDef;

  cmds["release"] = command("queues every job parked on an event", {
    args: [{ name: "event", description: "event id to release" }],
    handler: (o: unknown, a: unknown[]) => {
      const args = a as string[];
      const ids = q.release(q.connect(), args[0]);
      if (ids.length > 0) {
        process.stdout.write(ids.join("\n") + "\n");
      }
    },
  }) as unknown as CommandDef;

  cmds["cancel"] = command("cancels a job", {
    args: [{ name: "id", description: "job id" }],
    handler: (o: unknown, a: unknown[]) => {
      const args = a as string[];
      const ok = q.cancel(q.connect(), Number(args[0]));
      if (!ok) {
        fail("job " + args[0] + " not cancellable");
      }
    },
  }) as unknown as CommandDef;

  cmds["stats"] = command("prints the job count per state as JSON", {
    handler: () => {
      process.stdout.write(JSON.stringify(q.stats(q.connect())) + "\n");
    },
  }) as unknown as CommandDef;

  cmds["health"] = command("prints a fixed queue summary for scripts and panels", {
    options: { json: bool({ description: "one JSON object" }) },
    handler: (o: unknown) => {
      cmdHealth(q.connect(), asRecord(o)["json"] === true);
    },
  }) as unknown as CommandDef;

  cmds["why"] = command("explains a job's live state", {
    args: [{ name: "id", description: "job id" }],
    options: { json: bool({ description: "the machine record" }) },
    handler: (o: unknown, a: unknown[]) => {
      const args = a as string[];
      cmdWhy(q.connect(), args[0], asRecord(o)["json"] === true);
    },
  }) as unknown as CommandDef;

  cmds["logs"] = command("prints the captured stdout and stderr of a job's attempts", {
    args: [{ name: "id", description: "job id" }],
    options: {
      attempt: str({ description: "read that attempt instead of the newest", metavar: "N" }),
      json: bool({ description: "one machine record per attempt" }),
      follow: bool({ description: "tail new output" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      const opts = asRecord(o);
      const args = a as string[];
      const attempt = optInt(opts, "attempt", () => "logs --attempt: must be an integer");
      const attemptFilter = attempt !== null && attempt !== 0 ? attempt : null;
      return cmdLogs(q.connect(), args[0], attemptFilter, opts["follow"] === true, opts["json"] === true);
    },
  }) as unknown as CommandDef;

  cmds["events"] = command("prints the event log as JSONL, or follows it", {
    options: {
      follow: bool({ description: "keep polling" }),
      since: str({ description: "start after this event id", metavar: "ID" }),
      job: str({ description: "only this job's events", metavar: "ID" }),
      kind: str({ description: "filter by kind list", metavar: "a,b" }),
      search: str({ description: "substring search over metadata", metavar: "TEXT" }),
    },
    handler: (o: unknown) => {
      return cmdEvents(q.connect(), asRecord(o));
    },
  }) as unknown as CommandDef;

  cmds["send"] = command("delivers a message to an owner's inbox", {
    args: [{ name: "owner", description: "agent:<name>, job:<id> or pid:<n>" }, { name: "message", description: "message text" }],
    options: {
      kind: str({ description: "message kind (default message)", metavar: "K" }),
      dedupe: str({ description: "drop repeats of this key", metavar: "K" }),
      at: str({ description: "deliver after a delay or ISO timestamp", metavar: "WHEN" }),
      from: str({ description: "sender id", metavar: "F" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      const args = a as string[];
      cmdSend(q.connect(), args[0], args[1], asRecord(o));
    },
  }) as unknown as CommandDef;

  cmds["inbox"] = command("prints an owner's inbox as NDJSON", {
    args: [{ name: "owner", optional: true, description: "agent:<name>, job:<id> or pid:<n>" }],
    options: {
      self: bool({ description: "this job or process" }),
      peek: bool({ description: "do not mark messages as read" }),
      all: bool({ description: "include future deliveries" }),
      follow: bool({ description: "keep polling for new messages" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      const opts = asRecord(o);
      const args = a as (string | null)[];
      let owner: string | null = args.length > 0 ? args[0] : null;
      if (opts["self"] === true) {
        const v = env("JOB_ID");
        owner = v ? "job:" + v : "pid:" + process.ppid;
      }
      if (owner === null) {
        fail("inbox: give an owner (agent:<name>, job:<id>, pid:<n>) or --self");
      }
      return cmdInbox(q.connect(), owner, opts);
    },
  }) as unknown as CommandDef;

  cmds["forward"] = command("runs a command for each event", {
    options: {
      exec: str({ description: "command to run per event (required)", metavar: "CMD" }),
      machine: str({ description: "only events from this machine", metavar: "NAME" }),
      interval: str({ description: "poll interval in seconds", metavar: "N" }),
      cursor: str({ description: "cursor file path", metavar: "FILE" }),
      since: str({ description: "start after this event id", metavar: "ID" }),
      kinds: str({ description: "filter by kind list", metavar: "a,b" }),
      once: bool({ description: "drain once and exit" }),
      verbose: bool({ short: "v", description: "log what is forwarded" }),
    },
    handler: (o: unknown) => {
      return cmdForward(asRecord(o));
    },
  }) as unknown as CommandDef;

  cmds["audit"] = command("classifies resident agent sessions; report-only", {
    options: {
      json: bool({ description: "one record per row plus a summary object" }),
      "drift-only": bool({ description: "only the unseated rows" }),
    },
    handler: (o: unknown) => {
      const opts = asRecord(o);
      return cmdAudit(q.connect(), opts["json"] === true, opts["driftOnly"] === true);
    },
  }) as unknown as CommandDef;

  cmds["tui"] = command("the interactive triage screen (needs a TTY on stdout)", {
    handler: () => {
      return cmdTui(q.connect());
    },
  }) as unknown as CommandDef;

  cmds["doctor"] = command("prints a health report for this CLI install", {
    handler: () => {
      // dynamic import keeps the doctor's deps out of CLI-only startup
      void import("./doctor.ts").then((d) => d.run());
    },
  }) as unknown as CommandDef;

  return cmds;
}

// --- group verbs ----------------------------------------------------------
// The group verbs (lease, agent, cap, dead, service) keep their own
// sub-verb parsing: the historical messages are per-sub-verb strings that
// @cutils/cli 0.8.1 cannot express (it has no per-node custom error text).
// API-SWAP: 0.9.0 turns these into real nested `commands:` trees; the
// messages below move into the node schemas.

async function cmdLeaseAcquire(db: Database, o: Record<string, unknown>, args: string[]): Promise<void> {
  // Weighted semaphore leases with FIFO waits (surfaces-design.md). Open to
  // any process on the machine, job or not: the default owner is the parent
  // process of this CLI call, so a shim or hook that stays alive while the
  // tool runs keeps the lease; a dead owner is reaped within one poll cycle
  // of the next acquirer and the TTL is the final backstop.
  const key = args.length > 0 ? args[0] : null;
  const costRaw = optStr(o, "cost");
  const waitDur = optStr(o, "wait");
  const ownerRaw = optStr(o, "owner");
  if (key === null) {
    fail("lease acquire: give a lease key, e.g. coordinate lease acquire tool:vitest --cost 2 --wait 60s");
  }
  let cost = 1;
  if (costRaw !== null) {
    cost = parseCostFlag(costRaw);
  }
  if (cost <= 0) {
    fail("lease acquire --cost: must be a positive multiple of 0.25");
  }
  const limit = slotLimit(key);
  if (cost > limit) {
    process.stderr.write(
      JSON.stringify({ error: "ungrantable", key, cost, limit, detail: "cost exceeds the key limit; raise it in [slots] config" }) + "\n",
    );
    process.exit(4);
  }
  let owner = ownerRaw;
  if (owner === null) {
    owner = "pid:" + process.ppid;
  }
  const kind = owner.startsWith("pid:") ? "process" : owner.startsWith("job:") ? "job" : "agent";
  q.registerEntity(db, owner, kind, null);
  const immediate = q.acquireLease(db, key, owner, cost);
  if (immediate !== null) {
    const lease = q.qOne(db, "SELECT * FROM leases WHERE grant_id=?", [immediate]) as q.Lease;
    process.stdout.write(JSON.stringify({ ...lease, wait_id: null }) + "\n");
    return;
  }
  let deadlineAt: number | null = null;
  if (waitDur !== null) {
    const secs = parseDurationSecs(waitDur);
    if (secs === null || secs <= 0) {
      fail("lease acquire --wait: bad duration " + JSON.stringify(waitDur) + " (use e.g. 30s, 15m)");
    }
    deadlineAt = Date.now() / 1000 + secs;
  }
  const waitId = q.enqueueWait(db, key, owner, cost, deadlineAt);
  // Poll loop: every iteration runs the shared maintenance (expire TTLs,
  // reap dead owners, drain the FIFO), so any active waiter is its own
  // granter and no daemon is required for fairness.
  for (;;) {
    await new Promise((res) => setTimeout(res, 150));
    {
      using _tx = q.writeTx(db);
      q.maintainLeases(db, [key]);
    }
    const w = q.getWait(db, waitId);
    if (w === null) {
      process.exit(4);
    }
    if (w.state === "granted" && w.grant_id !== null) {
      const lease = q.qOne(db, "SELECT * FROM leases WHERE grant_id=?", [w.grant_id]) as q.Lease | null;
      if (lease !== null) {
        process.stdout.write(JSON.stringify({ ...lease, wait_id: waitId }) + "\n");
        process.exit(0);
      }
    }
    if (w.state === "expired") {
      process.stderr.write(JSON.stringify({ error: "timeout", key, wait_id: waitId }) + "\n");
      process.exit(3);
    }
    if (w.state === "cancelled") {
      process.stderr.write(JSON.stringify({ error: "cancelled", key, wait_id: waitId }) + "\n");
      process.exit(4);
    }
  }
}

// --- group verbs ----------------------------------------------------------
// The group verbs (lease, agent, cap, dead, service, daemon) keep their own
// sub-verb dispatch: @cutils/cli 0.8.1 has no per-node custom error text,
// and these verbs' historical messages are per-sub-verb strings that tests
// assert on. They are reached through the same argv seam as the library
// commands, so `coordinate lease acquire ...` still works exactly as before.
// API-SWAP: 0.9.0 turns these into real nested `commands:` trees; the
// messages below move into per-node schemas.

async function cmdLease(db: Database, rest: string[]): Promise<void> {
  const sub = rest[0];
  if (sub === "acquire") {
    let key: string | null = null;
    let cost = 1;
    let waitDur: string | null = null;
    let owner: string | null = null;
    for (let i = 1; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--cost") {
        cost = parseCostFlag(rest[++i]);
      } else if (t === "--wait") {
        waitDur = rest[++i];
      } else if (t === "--owner") {
        owner = rest[++i];
      } else if (t.startsWith("--cost=")) {
        cost = parseCostFlag(t.slice(7));
      } else if (t.startsWith("--wait=")) {
        waitDur = t.slice(7);
      } else if (t.startsWith("--owner=")) {
        owner = t.slice(8);
      } else if (!t.startsWith("--") && key === null) {
        key = t;
      } else {
        fail("lease acquire: unknown argument " + t);
      }
    }
    if (key === null) {
      fail("lease acquire: give a lease key, e.g. coordinate lease acquire tool:vitest --cost 2 --wait 60s");
    }
    if (cost <= 0) {
      fail("lease acquire --cost: must be a positive multiple of 0.25");
    }
    const limit = slotLimit(key);
    if (cost > limit) {
      process.stderr.write(
        JSON.stringify({ error: "ungrantable", key, cost, limit, detail: "cost exceeds the key limit; raise it in [slots] config" }) + "\n",
      );
      process.exit(4);
    }
    if (owner === null) {
      owner = "pid:" + process.ppid;
    }
    const kind = owner.startsWith("pid:") ? "process" : owner.startsWith("job:") ? "job" : "agent";
    q.registerEntity(db, owner, kind, null);
    const immediate = q.acquireLease(db, key, owner, cost);
    if (immediate !== null) {
      const lease = q.qOne(db, "SELECT * FROM leases WHERE grant_id=?", [immediate]) as q.Lease;
      process.stdout.write(JSON.stringify({ ...lease, wait_id: null }) + "\n");
      return;
    }
    let deadlineAt: number | null = null;
    if (waitDur !== null) {
      const secs = parseDurationSecs(waitDur);
      if (secs === null || secs <= 0) {
        fail("lease acquire --wait: bad duration " + JSON.stringify(waitDur) + " (use e.g. 30s, 15m)");
      }
      deadlineAt = Date.now() / 1000 + secs;
    }
    const waitId = q.enqueueWait(db, key, owner, cost, deadlineAt);
    // Poll loop: every iteration runs the shared maintenance (expire TTLs,
    // reap dead owners, drain the FIFO), so any active waiter is its own
    // granter and no daemon is required for fairness.
    for (;;) {
      await new Promise((res) => setTimeout(res, 150));
      {
        using _tx = q.writeTx(db);
        q.maintainLeases(db, [key]);
      }
      const w = q.getWait(db, waitId);
      if (w === null) {
        process.exit(4);
      }
      if (w.state === "granted" && w.grant_id !== null) {
        const lease = q.qOne(db, "SELECT * FROM leases WHERE grant_id=?", [w.grant_id]) as q.Lease | null;
        if (lease !== null) {
          process.stdout.write(JSON.stringify({ ...lease, wait_id: waitId }) + "\n");
          process.exit(0);
        }
      }
      if (w.state === "expired") {
        process.stderr.write(JSON.stringify({ error: "timeout", key, wait_id: waitId }) + "\n");
        process.exit(3);
      }
      if (w.state === "cancelled") {
        process.stderr.write(JSON.stringify({ error: "cancelled", key, wait_id: waitId }) + "\n");
        process.exit(4);
      }
    }
  } else if (sub === "release") {
    if (rest.length !== 2) {
      fail("lease release: give one grant id");
    }
    if (!q.releaseLease(db, rest[1])) {
      fail("lease release: no such grant " + rest[1]);
    }
  } else if (sub === "cancel") {
    if (rest.length !== 2) {
      fail("lease cancel: give one wait id");
    }
    if (!q.cancelWait(db, Number(rest[1]))) {
      fail("lease cancel: no queued wait " + rest[1]);
    }
  } else if (sub === "refresh") {
    if (rest.length !== 2) {
      fail("lease refresh: give one grant id");
    }
    if (!q.refreshLease(db, rest[1])) {
      fail("lease refresh: no such grant " + rest[1]);
    }
  } else if (sub === "list" || sub === "waits") {
    const rows = sub === "list" ? q.listLeases(db) : q.listWaits(db);
    for (const r of rows) {
      process.stdout.write(JSON.stringify(r) + "\n");
    }
  } else {
    fail("lease: action must be acquire, release, cancel, refresh, list or waits");
  }
}

function cmdAgent(db: Database, rest: string[]): void {
  // coordinate agent register <name> [--ttl S] / heartbeat / list / unregister
  const sub = rest[0];
  if (sub === "register") {
    if (rest.length < 2) {
      fail("agent register: give a name");
    }
    const name = rest[1].startsWith("agent:") ? rest[1] : "agent:" + rest[1];
    let ttl: number | null = 60;
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--ttl") {
        ttl = Number(rest[++i]);
      } else {
        fail("agent register: unknown argument " + rest[i]);
      }
    }
    q.registerEntity(db, name, "agent", ttl);
    process.stdout.write(name + "\n");
  } else if (sub === "heartbeat") {
    if (rest.length < 2) {
      fail("agent heartbeat: give a name");
    }
    const name = rest[1].startsWith("agent:") ? rest[1] : "agent:" + rest[1];
    if (!q.heartbeatEntity(db, name, 60)) {
      fail("agent heartbeat: no such agent " + name);
    }
  } else if (sub === "list") {
    const rows = q.qAll(db, "SELECT * FROM entities ORDER BY kind, id", []) as q.Entity[];
    for (const r of rows) {
      process.stdout.write(JSON.stringify(r) + "\n");
    }
  } else if (sub === "unregister") {
    if (rest.length < 2) {
      fail("agent unregister: give a name");
    }
    const name = rest[1].startsWith("agent:") ? rest[1] : "agent:" + rest[1];
    q.qRun(db, "DELETE FROM entities WHERE id=?", [name]);
  } else {
    fail("agent: action must be register, heartbeat, list or unregister");
  }
}

function cmdCap(db: Database, rest: string[]): void {
  // Runtime cap control. The values live in the queue DB, so the daemon
  // picks them up on its next claim: raising the cap frees queued jobs
  // immediately, lowering it never interrupts the jobs already running.
  const action = rest[0] === undefined ? "show" : rest[0];
  if (action === "show") {
    if (rest.length > 1) {
      fail("cap show: takes no arguments");
    }
    process.stdout.write(JSON.stringify(capSnapshot(db)) + "\n");
  } else if (action === "set") {
    let machineCapValue: number | null = null;
    let repoCapValue: number | null = null;
    let force = false;
    for (let i = 1; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--repo-cap") {
        repoCapValue = parseIntArg(rest[++i], "--repo-cap");
      } else if (t === "--machine-cap") {
        machineCapValue = parseIntArg(rest[++i], "--machine-cap");
      } else if (t === "--force") {
        force = true;
      } else {
        fail("cap set: unknown argument " + t);
      }
    }
    if (machineCapValue === null && repoCapValue === null) {
      fail("cap set: give --machine-cap N and/or --repo-cap N");
    }
    for (const [flag, v] of [
      ["--machine-cap", machineCapValue],
      ["--repo-cap", repoCapValue],
    ] as [string, number | null][]) {
      if (v !== null && v <= 0) {
        fail("cap set " + flag + ": must be a positive integer");
      }
    }
    const running = (q.qAll(db, "SELECT COUNT(*) AS c FROM jobs WHERE status='running'", []) as { c: number }[])[0].c;
    if (machineCapValue !== null && machineCapValue < running && !force) {
      fail(
        "cap set --machine-cap " +
          machineCapValue +
          ": " +
          running +
          " job(s) are running; lowering below that waits for them to drain. Pass --force to accept the overshoot.",
      );
    }
    if (machineCapValue !== null) {
      q.setCap(db, "machine", machineCapValue);
    }
    if (repoCapValue !== null) {
      q.setCap(db, "repo", repoCapValue);
    }
    process.stdout.write(JSON.stringify(capSnapshot(db)) + "\n");
  } else {
    fail("cap: action must be show or set");
  }
}

function cmdDead(db: Database, rest: string[]): void {
  const action = rest[0];
  if (action !== "retry") {
    fail("dead: action must be retry");
  }
  // A bulk retry revives every failed job, cancelled ones included, so it has
  // to be asked for by name: a bare `dead retry` refuses.
  if (rest.length !== 2) {
    fail("dead retry: give one job id, or --all to requeue every failed and dead job");
  }
  const ids = q.retryDead(db, rest[1] === "--all" ? null : parseIntArg(rest[1], "dead retry"));
  if (ids.length > 0) {
    process.stdout.write(ids.join("\n") + "\n");
  }
}

async function cmdService(rest: string[]): Promise<void> {
  const svc = await import("./service.ts");
  const action = rest[0];
  if (action === "install") {
    svc.cmdInstall(rest.slice(1));
  } else if (action === "uninstall") {
    if (rest.length > 1) {
      fail("service uninstall: takes no arguments");
    }
    svc.cmdUninstall();
  } else if (action === "status") {
    if (rest.length > 1) {
      fail("service status: takes no arguments");
    }
    svc.cmdStatus();
  } else {
    fail("service: action must be install, uninstall or status");
  }
}

async function cmdDaemon(rest: string[]): Promise<void> {
  if (rest[0] === "restart") {
    // Explicit upgrade handoff: spawn a replacement daemon from this binary,
    // then SIGTERM the running one. Safe at any time by the durability
    // contract; the implicit surface (binary-change auto-swap in the daemon)
    // covers package-manager upgrades with no command at all.
    const db2 = q.connect();
    const { restartDaemon } = await import("./upgrade.ts");
    const r = restartDaemon(db2, process.execPath);
    process.stdout.write(JSON.stringify(r) + "\n");
    process.exit(r.action === "restarted" ? 0 : 1);
  }
  // dynamic import keeps daemon deps out of CLI-only startup
  const d = await import("./daemon.ts");
  await d.run();
}

// ---------------------------------------------------------------- entrypoint

// The verbs the library dispatches. The group verbs (lease, agent, cap,
// dead, service, daemon) are handled before the library sees the argv, so
// their per-sub-verb error text stays byte-identical.
const GROUP_VERBS: string[] = ["lease", "agent", "cap", "dead", "service", "daemon"];

// The verbs whose command tokens follow the flags (argparse REMAINDER).
// The flags listed here are the ones the verb accepts before the command
// starts; anything else ends the flag section.
const REMAINDER_VERBS: Record<string, FlagSpec> = {
  enqueue: {
    names: ["--cwd", "--repo", "--priority", "--max-attempts", "--max-runtime", "--run-at", "--wait-on", "--shell", "--slot", "--acp", "--prompt", "--registry", "--lane"],
    valued: ["--cwd", "--repo", "--priority", "--max-attempts", "--max-runtime", "--run-at", "--wait-on", "--slot", "--acp", "--prompt", "--registry", "--lane"],
  },
  run: {
    names: ["--wait", "--key", "--cost", "--fail-fast", "--label", "--shell"],
    valued: ["--wait", "--key", "--cost", "--label", "--shell"],
    // --shell takes one string and then the command is done.
    stopAfter: ["--shell"],
    // `run pytest -x` passes -x to the tool, not to coordinate.
    singleDashIsCommand: true,
  },
};

// The command tokens the remainder split captured, per verb. The handlers
// read them from here instead of from the positional args.
const remainderCmds: Record<string, string[]> = {};

async function main(): Promise<void> {
  let argv = process.argv.slice(2);
  let rest = argv.slice(1);

  // Help and version come first: they must work without a queue file and
  // without opening the DB.
  if (argv.length === 0) {
    printRootHelp();
    process.exit(1);
  }
  if (argv[0] === "--version" || argv[0] === "-V" || argv[0] === "version") {
    const { CLI_VERSION } = await import("./version.ts");
    process.stdout.write("coordinate " + CLI_VERSION + "\n");
    return;
  }
  if (argv[0] === "-h" || argv[0] === "--help") {
    printRootHelp();
    return;
  }
  if (argv[0] === "help") {
    if (argv.length === 1) {
      printRootHelp();
      return;
    }
    const path = argv.slice(1).join(" ");
    if (!printVerbHelp(path)) {
      process.stderr.write("unknown command: " + path + " (run coordinate --help)\n");
      process.exit(1);
    }
    return;
  }

  const verb = argv[0];

  // A verb's own help request. The library would print its own screen for
  // the library-dispatched verbs, so the request is intercepted here and
  // every verb gets the same local screen.
  // API-SWAP (0.9): the library's sectioned renderer replaces the local one
  // and this branch disappears.
  if (rest.indexOf("--help") >= 0 || rest.indexOf("-h") >= 0) {
    if (!printVerbHelp(verb)) {
      printRootHelp();
    }
    return;
  }

  // A group verb's help request: `lease --help` lists the sub-verbs and
  // `lease acquire --help` documents one sub-verb.
  if (GROUP_VERBS.indexOf(verb) >= 0 && (rest.indexOf("--help") >= 0 || rest.indexOf("-h") >= 0)) {
    const path = rest[0] !== undefined && !rest[0].startsWith("-") ? verb + " " + rest[0] : verb;
    if (!printVerbHelp(path)) {
      printVerbHelp(verb);
    }
    return;
  }

  // The REMAINDER verbs: the command tokens are split off before the
  // library sees the argv, so a dash-leading command (`enqueue -- -odd`)
  // and a command without `--` (`enqueue ls -la`) both work.
  // API-SWAP (0.9: ArgSpec.remainder): the library's remainder spec does
  // this split itself and this branch disappears.
  if (verb === "enqueue" || verb === "run") {
    const spec = REMAINDER_VERBS[verb];
    // A help request on a remainder verb prints the verb's own screen; the
    // split would otherwise call --help an unknown option.
    if (rest.indexOf("--help") >= 0 || rest.indexOf("-h") >= 0) {
      if (!printVerbHelp(verb)) {
        printRootHelp();
      }
      return;
    }
    const split = splitRemainder(rest, spec);
    if (!split.ok) {
      fail(verb + ": unknown option " + split.badOption + " (put -- before a command that starts with a dash)");
    }
    remainderCmds[verb] = split.cmd;
    rest = split.flags;
    argv = [verb].concat(split.flags);
  }

  if (GROUP_VERBS.indexOf(verb) >= 0) {
    const db = q.connect();
    if (verb === "lease") {
      await cmdLease(db, rest);
    } else if (verb === "agent") {
      cmdAgent(db, rest);
    } else if (verb === "cap") {
      cmdCap(db, rest);
    } else if (verb === "dead") {
      cmdDead(db, rest);
    } else if (verb === "service") {
      await cmdService(rest);
    } else {
      await cmdDaemon(rest);
    }
    return;
  }

  // Everything else goes through the library's seam: it picks the command
  // node, parses the flags and dispatches to the handler.
  const prog: ProgramSpec<Record<string, never>, readonly never[]> = {
    name: "coordinate",
    commands: buildCommands(),
  };
  const code = await runAsync(prog as unknown as ProgramSpec<Record<string, never>, readonly never[]>, argv);
  process.exit(code);
}

main().catch((e) => {
  if (e instanceof ConfigError) {
    fail("coordinate: " + e.message);
  }
  fail(String(e instanceof Error ? e.message : e));
});
