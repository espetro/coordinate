// coordinate CLI: enqueue, status, jobs, wait-on, release, cancel, lease, run,
// send, inbox, agent, logs, why, health, stats, cap, events, forward, dead,
// audit, tui, doctor, daemon, service, version, help.
// Port of src/coordinate/cli.py (cmd lane only). Argv parsing, the help
// screens and the did-you-mean block all run on @cutils/cli 0.9.0
// (`runAsync` + `command()`), so the CLI surface is one nested command tree
// and no local argv parser remains.

import * as fs from "node:fs";
import * as path from "node:path";
import { bool, command, run, runAsync, str, type CommandDef, type ProgramSpec } from "@cutils/cli";
import { env } from "./env.ts";
import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import { jobRecord, queryJobs, queryEvents, whyJob, health, jobLogs, fmtCost, type JobQuery, type SortKey } from "./readmodel.ts";
import { renderJobsTable } from "./format-table.ts";
import { ConfigError, defaultMaxRuntimeS, observabilityMode, parseCost, parseDurationSecs, slotLimit, validateConfig as cfgValidate } from "./config.ts";
import { CLI_VERSION } from "./version.ts";
import { ProviderClient, resolveProvider } from "./provider.ts";
import { claimOne, replayOutbox, DEFAULT_BRIDGE } from "./provider-bridge.ts";

// The one-line summary on the root screen and the pointer to the docs.
const ROOT_SUMMARY = "a durable job queue for agents and tools on one machine";
const LEARN_MORE = "Full reference and guides: https://coordinated.pages.dev/docs/cli";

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
  // runTui resolves only when the app exits; its code (0 on quit, 130 on an
  // unhandled Ctrl+C) is the process's exit code.
  process.exit(await runTui(db, hooks));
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
    // The remainder arg captures the command verbatim: the option parsing
    // stops at the first non-option token (or at `--`), so `enqueue ls -la`
    // and `enqueue -- -odd-binary` both work.
    args: [{ name: "command", optional: true, remainder: true, description: "the command to run, after --" }],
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
      // The remainder arg hands the command tokens over as one array slot.
      const cmd = a.length > 0 && Array.isArray(a[0]) ? (a[0] as string[]) : [];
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
    // The remainder arg captures the command verbatim; --shell replaces it
    // and the handler validates.
    args: [{ name: "command", optional: true, remainder: true, description: "the command to run, after --" }],
    options: {
      wait: str({ description: "how long to queue for the lease before giving up", metavar: "DUR" }),
      key: str({ description: "force the lease key instead of classifying the command", metavar: "KEY" }),
      cost: str({ description: "lease units to take (default: the tool class cost or 1)", metavar: "N" }),
      "fail-fast": bool({ description: "refuse instead of queueing when the slot is full" }),
      label: str({ description: "seat label recorded with the lease", metavar: "TEXT" }),
      shell: str({ description: "run ONE string via sh -c", metavar: "CMD" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      // The remainder arg hands the command tokens over as one array slot.
      const cmd = a.length > 0 && Array.isArray(a[0]) ? (a[0] as string[]) : [];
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

  // Preemption: the operator's view of who could shed work and how to ask for
  // it. The daemon's own policy (COORDINATE_PREEMPT) does the automatic half;
  // these verbs are the manual half, for the moment an agent says "tsc is
  // holding the lock" and the operator wants the slot back.
  cmds["preempt"] = command("shows which running jobs could be shed, or sheds one", {
    args: [{ name: "id", description: "running job id to shed", optional: true }],
    options: {
      "for": str({ description: "queued job id the slot is wanted for", metavar: "ID" }),
      priority: str({ description: "raise a queued job's priority instead of shedding", metavar: "N" }),
      margin: str({ description: "minimum priority difference to shed (default 10)", metavar: "N" }),
      dry: bool({ description: "show what would happen without signalling anything" }),
    },
    handler: (o: unknown, a: unknown[]) => {
      // An absent optional positional arrives as null on the native path, so
      // normalize here before the length checks below.
      const args = (a as (string | null)[]).filter((x): x is string => typeof x === "string" && x !== "");
      const opts = asRecord(o);
      return cmdPreempt(q.connect(), args, opts);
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

  // The daemon runs the claim loop, so it cannot have a handler on this
  // process; `restart` is a real sub-verb and the bare verb runs the loop.
  cmds["daemon"] = command("runs the claim loop on this machine", {
    args: [{ name: "action", description: "restart: hand off to the current binary", optional: true }],
    handler: (o: unknown, a: unknown[]) => {
      // An optional arg absent from the argv arrives as null on the native
      // path (the type claim rejects it before the string cast would), so
      // normalize here before the rest[] index.
      const rest = a.map((x) => (typeof x === "string" ? x : ""));
      return cmdDaemon(rest);
    },
  }) as unknown as CommandDef;

  // The group verbs (lease, agent, cap, dead, service) are nested command
  // trees, so the library renders their per-sub-verb screens.
  const groups = buildGroupCommands();
  for (const name of Object.keys(groups)) {
    cmds[name] = groups[name];
  }

  return cmds;
}

// --- provider verbs --------------------------------------------------------
// The provider group is coordinate's view of an external task provider. It is
// a thin, honest surface: it shows what the provider holds, it claims and
// settles tasks under the bridge's rules, and it says plainly when no
// provider is configured. Every verb works the same without a provider, so the
// CLI never depends on one.
//
// The provider itself is a vendor-neutral child process: coordinate asks it
// for work over a JSON-line protocol, and the adapter holds the vendor's SDK.

// The provider client, or a plain reason why there is none. The provider comes
// from COORDINATE_PROVIDER, its command from COORDINATE_PROVIDER_COMMAND and
// its config from COORDINATE_PROVIDER_CONFIG.
function providerClientOrFail(): ProviderClient {
  const resolved = resolveProvider();
  if (resolved.spec === null) {
    fail("provider: no provider configured (" + (resolved.reason ?? "unset") + "); set COORDINATE_PROVIDER");
  }
  return new ProviderClient(resolved.spec);
}

// The bridge's settings, read from the environment so a shell can point one
// daemon at one scope without a config file.
function bridgeConfigFromEnv(): typeof DEFAULT_BRIDGE {
  const scope = env("PROVIDER_SCOPE", DEFAULT_BRIDGE.scope) ?? DEFAULT_BRIDGE.scope;
  const leaseRaw = env("PROVIDER_LEASE");
  const leaseS = leaseRaw === null ? DEFAULT_BRIDGE.leaseS : Number(leaseRaw);
  const waitRaw = env("PROVIDER_WAIT");
  const waitS = waitRaw === null ? DEFAULT_BRIDGE.waitS : Number(waitRaw);
  return {
    scope: scope,
    labels: {},
    leaseS: Number.isFinite(leaseS) ? leaseS : DEFAULT_BRIDGE.leaseS,
    waitS: Number.isFinite(waitS) ? waitS : DEFAULT_BRIDGE.waitS,
    pollS: DEFAULT_BRIDGE.pollS,
    cwd: null,
    lane: null,
  };
}

// `provider claim`: take one ready task and run it here. Prints the job id it
// became, or nothing when the provider had nothing ready.
async function cmdProviderClaim(db: Database, o: Record<string, unknown>): Promise<void> {
  const client = providerClientOrFail();
  const cfg = bridgeConfigFromEnv();
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const jid = await claimOne(db, client, cfg, stats);
  if (jid === null) {
    if (stats.lastError !== null) {
      fail("provider claim: " + stats.lastError);
    }
    process.stdout.write(JSON.stringify({ claimed: false }) + "\n");
    return;
  }
  const taskId = q.qOne(db, "SELECT task_id FROM provider_tasks ORDER BY claimed_at DESC LIMIT 1", []) as { task_id: string } | null;
  process.stdout.write(JSON.stringify({ claimed: true, job: jid, task: taskId === null ? null : taskId.task_id }) + "\n");
}

// `provider flush`: replay the writes the provider could not take while it
// was down.
async function cmdProviderFlush(db: Database): Promise<void> {
  const client = providerClientOrFail();
  const stats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null as string | null };
  const sent = await replayOutbox(db, client, stats);
  process.stdout.write(
    JSON.stringify({ sent: sent, pending: q.countOutbox(db), error: stats.lastError }) + "\n",
  );
}

// `provider status`: which provider is configured and what this machine holds
// of it.
async function cmdProviderStatus(db: Database, o: Record<string, unknown>): Promise<void> {
  const resolved = resolveProvider();
  if (resolved.spec === null) {
    process.stdout.write(JSON.stringify({ configured: false, reason: resolved.reason }) + "\n");
    return;
  }
  const rows = q.listProviderTasks(db, null);
  const outbox = q.countOutbox(db);
  const report: Record<string, unknown> = {
    configured: true,
    provider: resolved.spec.id,
    command: resolved.spec.command,
    tasks: rows.map((r) => ({ task: r.task_id, state: r.state, epoch: r.epoch, lease_until: r.lease_until, outcome: r.outcome })),
    outbox_pending: outbox,
  };
  const client = new ProviderClient(resolved.spec);
  try {
    const listed = await client.list(bridgeConfigFromEnv().scope, "", 20);
    report["tasks_available"] = listed.length;
  } catch (e) {
    report["error"] = e instanceof Error ? e.message : String(e);
  } finally {
    await client.close();
  }
  process.stdout.write(JSON.stringify(report) + "\n");
}

// `provider tasks`: list the tasks this machine has claimed and how they
// ended.
function cmdProviderTasks(db: Database, o: Record<string, unknown>): void {
  const state = optStr(o, "state");
  for (const r of q.listProviderTasks(db, state)) {
    process.stdout.write(JSON.stringify({ task: r.task_id, scope: r.channel, state: r.state, epoch: r.epoch, lease_until: r.lease_until, outcome: r.outcome }) + "\n");
  }
}

// --- preemption verbs ------------------------------------------------------
// The operator's half of preemption: see who could shed work, and ask for a
// slot back. The daemon's own policy (COORDINATE_PREEMPT) does the automatic
// half; these verbs are the manual half, for when an agent says "tsc is
// holding the lock" and the operator wants the slot back now.

async function cmdPreempt(db: Database, args: string[], opts: Record<string, unknown>): Promise<void> {
  const { preemptionConfig, preemptCandidates, foreignHolders } = await import("./preemption.ts");
  const cfg = preemptionConfig();
  // An absent option arrives as "" (the library's zero value for a value
  // option), never as undefined. optStr/optNum map "" to null so "not given"
  // stays distinguishable from "given as 0".
  const forJid = optNum(opts, "for");
  const priority = optNum(opts, "priority");
  const dry = opts["dry"] === true;
  const margin = optNum(opts, "margin");
  const cfgOverride = margin === null ? undefined : { margin };

  if (args.length === 0 && forJid === null && priority === null) {
    // No arguments: show what could be shed, under the current policy.
    // Override margin if --margin was given; enable for listing even if
    // the daemon's automatic policy is off, because the operator asked.
    const candidates = preemptCandidates(db, { ...cfgOverride, enabled: true });
    const foreigners = foreignHolders(db, { ...cfgOverride, enabled: true });
    const out = candidates.map((c) => ({ jid: c.jid, kind: c.kind, priority: c.priority, pgid: c.pgid, for_jid: c.forJid, for_priority: c.forPriority, key: c.key, elapsed_s: Math.round(c.elapsedS) }));
    const foreignOut = foreigners.map((f) => ({ owner: f.ownerId, pid: f.pid, key: f.key, cost: f.cost, acquired_at: f.acquiredAt, elapsed_s: Math.round(f.elapsedS), for_jid: f.forJid, for_priority: f.forPriority }));
    process.stdout.write(JSON.stringify({ candidates: out, foreign_holders: foreignOut, enabled: cfg.enabled }) + "\n");
    return;
  }

  if (priority !== null && args.length === 1) {
    // Raise a queued job's priority: the demand signal. A queued job with a
    // higher priority is what makes a preemption candidate appear.
    const jid = Number(args[0]);
    const ok = q.setPriority(db, jid, priority);
    if (!ok) {
      fail("job " + args[0] + " is not queued or waiting");
    }
    process.stdout.write(JSON.stringify({ reprioritized: jid, priority: priority }) + "\n");
    return;
  }

  if (args.length === 1) {
    // Request a running job to be preempted. The daemon will kill its process
    // group and commit the requeue. The CLI does not kill the group itself,
    // because the daemon owns the child and killing from a different process
    // risks a pid-reuse race.
    const jid = Number(args[0]);
    const job = q.getJob(db, jid);
    if (job === null) {
      fail("no such job: " + args[0]);
    }
    if (job.status !== "running") {
      fail("job " + args[0] + " is not running (status " + job.status + ")");
    }
    const reason = forJid === null ? "operator preempt" : "preempted for job " + String(forJid);
    if (dry) {
      process.stdout.write(JSON.stringify({ would_preempt: jid, pgid: job.pgid, reason: reason }) + "\n");
      return;
    }
    const ok = q.requestPreempt(db, jid, reason);
    if (!ok) {
      fail("job " + args[0] + " could not be preempted (already requested or not running)");
    }
    process.stdout.write(JSON.stringify({ preempt_requested: jid, reason: reason, note: "the daemon will stop the process and requeue the job" }) + "\n");
    return;
  }

  fail("usage: coordinate preempt [jobId] [--for jobId] [--priority N] [--margin N] [--dry]");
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
// The group verbs (lease, agent, cap, dead, service) are nested command trees
// in the library: each sub-verb is a node with its own args, options and
// handler, so the library renders the per-sub-verb help screens and parses
// the flags. The handler bodies keep the historical behavior and exit codes.

function buildGroupCommands(): Record<string, CommandDef> {
  const cmds: Record<string, CommandDef> = {};

  cmds["lease"] = command("weighted semaphore leases with FIFO waits (no daemon needed)", {
    commands: {
      acquire: command("acquire units of a key, or queue for them", {
        args: [{ name: "key", description: "lease key, e.g. tool:vitest" }],
        options: {
          cost: str({ description: "units to acquire (default 1)", metavar: "N" }),
          wait: str({ description: "max time to wait; exit 3 on timeout", metavar: "DUR" }),
          owner: str({ description: "owner id (default pid:<ppid>)", metavar: "ID" }),
        },
        handler: (o: unknown, a: unknown[]) => {
          return cmdLeaseAcquire(q.connect(), asRecord(o), a as string[]);
        },
      }) as unknown as CommandDef,
      release: command("release a grant early", {
        args: [{ name: "grant-id", description: "grant id" }],
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          if (!q.releaseLease(q.connect(), args[0])) {
            fail("lease release: no such grant " + args[0]);
          }
        },
      }) as unknown as CommandDef,
      refresh: command("extend a grant's TTL", {
        args: [{ name: "grant-id", description: "grant id" }],
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          if (!q.refreshLease(q.connect(), args[0])) {
            fail("lease refresh: no such grant " + args[0]);
          }
        },
      }) as unknown as CommandDef,
      cancel: command("cancel a queued wait", {
        args: [{ name: "wait-id", description: "wait id" }],
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          if (!q.cancelWait(q.connect(), Number(args[0]))) {
            fail("lease cancel: no queued wait " + args[0]);
          }
        },
      }) as unknown as CommandDef,
      list: command("print live leases as NDJSON", {
        handler: () => {
          for (const r of q.listLeases(q.connect())) {
            process.stdout.write(JSON.stringify(r) + "\n");
          }
        },
      }) as unknown as CommandDef,
      waits: command("print queued waits as NDJSON", {
        handler: () => {
          for (const r of q.listWaits(q.connect())) {
            process.stdout.write(JSON.stringify(r) + "\n");
          }
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  cmds["agent"] = command("resident agent registry", {
    commands: {
      register: command("register an agent", {
        args: [{ name: "name", description: "agent name" }],
        options: { ttl: str({ description: "seconds before the registration lapses (default 60)", metavar: "S" }) },
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          const name = args[0].startsWith("agent:") ? args[0] : "agent:" + args[0];
          const ttl = optNum(asRecord(o), "ttl") ?? 60;
          q.registerEntity(q.connect(), name, "agent", ttl);
          process.stdout.write(name + "\n");
        },
      }) as unknown as CommandDef,
      heartbeat: command("refresh an agent's registration", {
        args: [{ name: "name", description: "agent name" }],
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          const name = args[0].startsWith("agent:") ? args[0] : "agent:" + args[0];
          if (!q.heartbeatEntity(q.connect(), name, 60)) {
            fail("agent heartbeat: no such agent " + name);
          }
        },
      }) as unknown as CommandDef,
      list: command("print registered entities as NDJSON", {
        handler: () => {
          const rows = q.qAll(q.connect(), "SELECT * FROM entities ORDER BY kind, id", []) as q.Entity[];
          for (const r of rows) {
            process.stdout.write(JSON.stringify(r) + "\n");
          }
        },
      }) as unknown as CommandDef,
      unregister: command("remove an agent", {
        args: [{ name: "name", description: "agent name" }],
        handler: (o: unknown, a: unknown[]) => {
          const args = a as string[];
          const name = args[0].startsWith("agent:") ? args[0] : "agent:" + args[0];
          q.qRun(q.connect(), "DELETE FROM entities WHERE id=?", [name]);
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  cmds["cap"] = command("runtime cap control", {
    commands: {
      show: command("print caps, running count and machine as JSON", {
        handler: () => {
          process.stdout.write(JSON.stringify(capSnapshot(q.connect())) + "\n");
        },
      }) as unknown as CommandDef,
      set: command("write the machine or repo cap", {
        options: {
          "machine-cap": str({ description: "max running jobs on this machine", metavar: "N" }),
          "repo-cap": str({ description: "max running jobs per repo key", metavar: "N" }),
          force: bool({ description: "accept lowering below the running count" }),
        },
        handler: (o: unknown) => {
          const opts = asRecord(o);
          const machineCap = optInt(opts, "machineCap", (raw) => "cap set --machine-cap: invalid int value: " + JSON.stringify(raw));
          const repoCap = optInt(opts, "repoCap", (raw) => "cap set --repo-cap: invalid int value: " + JSON.stringify(raw));
          if (machineCap === null && repoCap === null) {
            fail("cap set: give --machine-cap N and/or --repo-cap N");
          }
          const db = q.connect();
          for (const [flag, v] of [
            ["--machine-cap", machineCap],
            ["--repo-cap", repoCap],
          ] as [string, number | null][]) {
            if (v !== null && v <= 0) {
              fail("cap set " + flag + ": must be a positive integer");
            }
          }
          const running = (q.qAll(db, "SELECT COUNT(*) AS c FROM jobs WHERE status='running'", []) as { c: number }[])[0].c;
          if (machineCap !== null && machineCap < running && opts["force"] !== true) {
            fail(
              "cap set --machine-cap " +
                machineCap +
                ": " +
                running +
                " job(s) are running; lowering below that waits for them to drain. Pass --force to accept the overshoot.",
            );
          }
          if (machineCap !== null) {
            q.setCap(db, q.SETTING_MACHINE_CAP, machineCap);
          }
          if (repoCap !== null) {
            q.setCap(db, q.SETTING_REPO_CAP, repoCap);
          }
          process.stdout.write(JSON.stringify(capSnapshot(db)) + "\n");
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  cmds["dead"] = command("requeues failed and dead jobs", {
    commands: {
      retry: command("requeue one job, or all of them with --all", {
        args: [{ name: "id", description: "job id", optional: true }],
        options: { all: bool({ description: "requeue every failed and dead job, cancelled included" }) },
        handler: (o: unknown, a: unknown[]) => {
          const opts = asRecord(o);
          const args = a as (string | null)[];
          const db = q.connect();
          // A bulk retry revives every failed job, cancelled ones included, so
          // it has to be asked for by name: a bare `dead retry` refuses.
          if (opts["all"] === true) {
            const ids = q.retryDead(db, null);
            if (ids.length > 0) {
              process.stdout.write(ids.join("\n") + "\n");
            }
            return;
          }
          const idText = args[0] ?? null;
          if (idText === null) {
            fail("dead retry: give one job id, or --all to requeue every failed and dead job");
          }
          const ids = q.retryDead(db, parseIntArg(idText, "dead retry"));
          if (ids.length > 0) {
            process.stdout.write(ids.join("\n") + "\n");
          }
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  cmds["provider"] = command("an external task provider: claim work here, settle it there", {
    commands: {
      status: command("show the provider config and this machine's claims", {
        handler: () => {
          return cmdProviderStatus(q.connect(), asRecord({}));
        },
      }) as unknown as CommandDef,
      claim: command("claim one ready task and run it as a local job", {
        handler: () => {
          return cmdProviderClaim(q.connect(), asRecord({}));
        },
      }) as unknown as CommandDef,
      flush: command("replay the writes the provider could not take", {
        handler: () => {
          return cmdProviderFlush(q.connect());
        },
      }) as unknown as CommandDef,
      tasks: command("list the provider tasks this machine has claimed", {
        options: { state: str({ description: "filter by state, e.g. claimed", metavar: "STATE" }) },
        handler: (o: unknown) => {
          cmdProviderTasks(q.connect(), asRecord(o));
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  cmds["service"] = command("installs or inspects the daemon as a user service", {
    commands: {
      install: command("install the user service unit", {
        options: { force: bool({ description: "overwrite a differing unit" }) },
        handler: (o: unknown) => {
          const svc = import("./service.ts");
          return svc.then((s) => s.cmdInstall(asRecord(o)["force"] === true ? ["--force"] : []));
        },
      }) as unknown as CommandDef,
      uninstall: command("stop and remove the unit", {
        handler: () => {
          return import("./service.ts").then((s) => s.cmdUninstall());
        },
      }) as unknown as CommandDef,
      status: command("report installed, enabled and running state", {
        handler: () => {
          return import("./service.ts").then((s) => s.cmdStatus());
        },
      }) as unknown as CommandDef,
    },
  }) as unknown as CommandDef;

  return cmds;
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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  // Version comes first: it must work without a queue file.
  if (argv.length === 0) {
    // The library's root screen; exit 1 because the CLI is waiting for a verb.
    runHelpOnly();
    process.exit(1);
  }
  if (argv[0] === "--version" || argv[0] === "-V" || argv[0] === "version") {
    process.stdout.write("coordinate " + CLI_VERSION + "\n");
    return;
  }

  // Everything else goes through the library's seam: it picks the command
  // node, parses the flags, renders the help screens (`--help`, `help <verb>`,
  // group-verb sub-screens), prints the did-you-mean block on an unknown verb
  // and dispatches to the handler.
  const prog: ProgramSpec<Record<string, never>, readonly never[]> = {
    name: "coordinate",
    version: CLI_VERSION,
    description: ROOT_SUMMARY,
    help: { width: 90 },
    learnMore: LEARN_MORE,
    commands: buildCommands(),
  };
  const code = await runAsync(prog as unknown as ProgramSpec<Record<string, never>, readonly never[]>, argv);
  process.exit(code);
}

// The library's root help screen, printed without a DB connection.
function runHelpOnly(): void {
  const prog: ProgramSpec<Record<string, never>, readonly never[]> = {
    name: "coordinate",
    version: CLI_VERSION,
    description: ROOT_SUMMARY,
    help: { width: 90 },
    learnMore: LEARN_MORE,
    commands: buildCommands(),
  };
  // The library prints the screen and returns 0; the CLI with no arguments
  // is waiting for a verb, so the exit stays 1.
  run(prog as unknown as ProgramSpec<Record<string, never>, readonly never[]>, []);
  process.exit(1);
}

main().catch((e) => {
  if (e instanceof ConfigError) {
    fail("coordinate: " + e.message);
  }
  fail(String(e instanceof Error ? e.message : e));
});
