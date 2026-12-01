// coordinate CLI: enqueue, status, wait-on, release, cancel, stats, dead, daemon.
// Port of src/coordinate/cli.py (cmd lane only). Uses hand-rolled argv parsing that
// mirrors argparse semantics (REMAINDER after `--`), because @cutils/cli owns the
// subcommand seam only and cannot express positional remainder commands in-subset.

import * as fs from "node:fs";
import * as path from "node:path";
import { env } from "./env.ts";
import * as q from "./queue.ts";
import type { Database } from "@cutils/sqlite";
import { jobRecord, queryJobs, queryEvents, whyJob, health, jobLogs, type JobQuery, type SortKey } from "./readmodel.ts";
import { renderJobsTable } from "./format-table.ts";
import { listAgents, missingCommand, resolveAgentCommand } from "./agents.ts";
import { daemonWarning, waitForJob } from "./wait.ts";
import { ConfigError, acpPermission, defaultMaxRuntimeS, observabilityMode, parseDurationSecs, retentionTtlS, validateConfig as cfgValidate } from "./config.ts";

function cfgMode(): string {
  try {
    return observabilityMode();
  } catch {
    return "unknown";
  }
}

function usage(): string {
  return (
    "usage: coordinate <verb> [args]\n" +
    "verbs: setup, enqueue, wait <id>, acp list|check, metrics, prune, status [--self], jobs, wait-on <id> <event>, release <event>, cancel <id>, stats, cap [show|set --machine-cap N|--repo-cap N] [--force], events [--follow] [--since ID], forward [--exec CMD] [--once], dead retry <id>|--all, logs <id> [--attempt N] [--follow], why <id> [--json], health [--json], tui, daemon [restart], doctor, service install [--force]|uninstall|status\n" +
    "audit [--json] [--drift-only] classifies resident agent sessions as queued, seated, parked, unseated-t3 or ad-hoc; report-only\n" +
    "jobs [--status a,b] [--kind a,b] [--search TEXT] [--sort id|created|priority|status|runtime] [--asc|--desc] [--limit N] [--json] [--watch] prints a human table; --json emits one v1 job JSON object per line (see docs/machine-schema.md)\n" +
    "logs <id> prints the newest captured stdout and stderr; --attempt N reads that attempt, --json emits paths and byte counts, --follow tails new output\n" +
    "why <id> explains the job's live state: blockers, next step, log pointers (--json for the machine record)\n" +
    "health prints a fixed queue summary; --json emits the one-object v1 machine record\n" +
    "tui runs the interactive triage screen (needs a TTY on stdout); hooks come from [tui] in config.toml\n" +
    "enqueue --acp <agent> --cwd <dir> --prompt <text> queues an agent session; --permission allow|reject answers the agent's tool requests (default reject), --registry FILE replaces the agent list\n" +
    "wait <id> [--timeout DUR] prints the job's output until it ends; exits 0 when done, 1 otherwise, 124 on timeout\n" +
    "prune [--older-than DUR] [--dry-run] [--vacuum] deletes finished jobs, events and logs past the retention period ([retention] ttl, default 30d)\n" +
    "setup [--all|--service|--guard|--seats] [--guard-mode warn|block] [--dry-run] [--json] shows what is wired up and changes only what the flags name\n" +
    "metrics [--since 24h|7d|all] [--json] reports the work the queue carried: jobs, wait and run times, seats, agent sessions, drift (default 7d)\n" +
    "acp list [--json] shows the agents --acp accepts; acp check <agent> runs the protocol handshake without sending a prompt\n" +
    "enqueue options:\n" +
    "  --cwd DIR           working directory for the job\n" +
    "  --repo KEY          per-repo cap key (default: cwd; an empty value skips the key)\n" +
    "  --priority N        higher numbers claim first (default 0)\n" +
    "  --max-attempts N    starts allowed after lease expiries (default 3)\n" +
    "  --max-runtime DUR   execution-time cap, e.g. 15m, 2h, 90s (0 = unbounded;\n" +
    "                      default comes from [defaults] max_runtime in config.toml)\n" +
    "  --run-at WHEN       earliest start, as a delay (30s, 15m, 2h) or an ISO\n" +
    "                      timestamp (2026-11-23T18:00:00Z); the job stays queued\n" +
    "                      until then\n" +
    "  --wait-on EVENT     park the job immediately on this event id\n" +
    "  --slot KEY          extra tool-level slot key (repeatable), e.g. --slot tool:vitest\n" +
    "  --shell             cmd is ONE string, stored and run verbatim via sh -c\n" +
    "  --follow            wait for the job: output on stdout, exit 0 only when it is done\n"
  );
}

function fail(msg: string): never {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

// After an enqueue: print the id, or with --follow wait for the job and exit
// with its result. The id then goes to stderr so stdout is the job's output.
async function enqueued(db: Database, jid: number, follow: boolean): Promise<void> {
  if (follow) {
    process.stderr.write("coordinate: job " + String(jid) + " enqueued\n");
    process.exit(await waitForJob(db, jid, null));
  }
  process.stdout.write(String(jid) + "\n");
  const warning = daemonWarning(db);
  if (warning !== null) {
    process.stderr.write(warning + "\n");
  }
}

// `acp list` shows the agents an ACP job can name; `acp check` starts one and
// runs the protocol handshake, without creating a session or sending a prompt.
async function acpVerb(rest: string[]): Promise<void> {
  const sub = rest.length > 0 ? rest[0] : "list";
  let asJson = false;
  let registry: string | null = null;
  const names: string[] = [];
  for (let i = 1; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--json") {
      asJson = true;
    } else if (t === "--registry") {
      i = i + 1;
      if (i >= rest.length) {
        fail("acp: --registry needs a file");
      }
      registry = rest[i];
    } else if (t.startsWith("--")) {
      fail("acp: unknown argument " + t);
    } else {
      names.push(t);
    }
  }
  if (sub === "list") {
    for (const a of listAgents(registry)) {
      if (asJson) {
        process.stdout.write(JSON.stringify({ v: 1, name: a.name, command: a.command, args: a.args, source: a.source, installed: a.path !== null, path: a.path }) + "\n");
      } else {
        const state = a.path !== null ? "installed" : "missing" + (a.install === "" ? "" : ": " + a.install);
        process.stdout.write(a.name.padEnd(11) + " " + [a.command].concat(a.args).join(" ").padEnd(27) + " " + state + "\n");
      }
    }
    return;
  }
  if (sub === "check") {
    if (names.length !== 1) {
      fail("acp check: name one agent (see `coordinate acp list`)");
    }
    const { checkAgent } = await import("./acp.ts");
    const result = await checkAgent(names[0], registry);
    process.stdout.write(JSON.stringify(result) + "\n");
    process.exit(result.ok ? 0 : 1);
  }
  fail("acp: expected list or check");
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
  if (/^[0-9]+(\.[0-9]+)?[smhd]?$/.test(t)) {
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

interface Opts {
  cwd: string | null;
  repo: string | null;
  priority: number;
  maxAttempts: number;
  maxRuntime: string | null;
  runAt: string | null;
  waitOn: string | null;
  shell: boolean;
  selfFlag: boolean;
  slots: string[];
  acp: string | null;
  prompt: string | null;
  registry: string | null;
  permission: string | null;
  follow: boolean;
}

function opts(): Opts {
  return { cwd: null, repo: null, priority: 0, maxAttempts: 3, maxRuntime: null, runAt: null, waitOn: null, shell: false, selfFlag: false, slots: [], acp: null, prompt: null, registry: null, permission: null, follow: false };
}

function isEnqueueOption(name: string): boolean {
  return (
    name === "--cwd" || name === "--repo" || name === "--priority" || name === "--max-attempts" ||
    name === "--max-runtime" || name === "--run-at" || name === "--wait-on" || name === "--shell" || name === "--slot" ||
    name === "--acp" || name === "--prompt" || name === "--registry" || name === "--permission" || name === "--follow"
  );
}

function optionTakesValue(name: string): boolean {
  return name !== "--shell" && name !== "--follow";
}

// argparse type=int parity: a non-integer exits with a clear message, not a stack trace.
function parseIntArg(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    fail("enqueue " + flag + ": invalid int value: " + JSON.stringify(raw));
  }
  return n;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(
      usage(),
    );
    process.exit(argv.length === 0 ? 1 : 0);
  }
  if (argv[0] === "--version" || argv[0] === "-V" || argv[0] === "version") {
    const { CLI_VERSION } = await import("./version.ts");
    process.stdout.write("coordinate " + CLI_VERSION + "\n");
    return;
  }
  const verb = argv[0];
  const rest = argv.slice(1);

  if (verb === "keeper") {
    // Hidden: the process that holds running jobs across daemon restarts.
    import("./keeper.ts").then((k) => k.runKeeper()).catch((e) => fail(String(e)));
    return;
  }

  if (verb === "daemon") {
    if (rest[0] === "restart") {
      // Explicit upgrade handoff: spawn a replacement daemon from this binary,
      // then SIGTERM the running one. Running jobs are interrupted when their
      // leases expire (see upgrade.ts), so restart when none is running. The
      // daemon's binary-change swap covers package-manager upgrades.
      const db2 = q.connect();
      const { restartDaemon } = await import("./upgrade.ts");
      const r = restartDaemon(db2, process.execPath);
      process.stdout.write(JSON.stringify(r) + "\n");
      process.exit(r.action === "restarted" ? 0 : 1);
    }
    // dynamic import keeps daemon deps out of CLI-only startup
    import("./daemon.ts").then((d) => d.run()).catch((e) => fail(String(e)));
    return;
  }

  const db = q.connect();

  if (verb === "enqueue") {
    // fail loudly on an unreadable or invalid config instead of silently defaulting
    cfgValidate();
    const o = opts();
    let cmd: string[] = [];
    // argparse REMAINDER parity (cli.py:56): everything from the first non-option token on,
    // or from the first `--`, is the command. `--opt=value` is accepted like argparse.
    let flagPart: string[];
    let valuePart: string[];
    const dashed = rest.indexOf("--");
    if (dashed >= 0) {
      flagPart = rest.slice(0, dashed);
      valuePart = rest.slice(dashed + 1);
    } else {
      let first = rest.length;
      for (let i = 0; i < rest.length; i++) {
        if (!rest[i].startsWith("--")) {
          first = i;
          break;
        }
        if (rest[i] === "--shell" || rest[i] === "--follow") {
          // store_true flags; REMAINDER stops at the first positional anyway
          continue;
        }
        const eq = rest[i].indexOf("=");
        const name = eq === -1 ? rest[i] : rest[i].slice(0, eq);
        if (!isEnqueueOption(name)) {
          first = i;
          break;
        }
        if (eq === -1 && optionTakesValue(name)) {
          i = i + 1;
        }
      }
      flagPart = rest.slice(0, first);
      valuePart = rest.slice(first);
    }
    if (valuePart.length > 0 && valuePart[0] === "--") {
      valuePart = valuePart.slice(1);
    }
    // Without an explicit `--`, a leading dash is a mistyped or unsupported
    // option (`enqueue --help`), never a program to run.
    if (dashed < 0 && valuePart.length > 0 && valuePart[0].startsWith("-")) {
      fail("enqueue: unknown option " + valuePart[0] + " (put -- before a command that starts with a dash)");
    }
    for (let i = 0; i < flagPart.length; i++) {
      const t = flagPart[i];
      const eq = t.indexOf("=");
      const name = eq === -1 ? t : t.slice(0, eq);
      const inline = eq === -1 ? null : t.slice(eq + 1);
      const need = () => {
        if (inline !== null) {
          return inline;
        }
        i = i + 1;
        if (i >= flagPart.length) {
          fail("enqueue: argument " + name + ": expected one value");
        }
        return flagPart[i];
      };
      if (name === "--cwd") {
        o.cwd = need();
      } else if (name === "--repo") {
        o.repo = need();
      } else if (name === "--priority") {
        o.priority = parseIntArg(need(), "--priority");
      } else if (name === "--max-attempts") {
        o.maxAttempts = parseIntArg(need(), "--max-attempts");
      } else if (name === "--max-runtime") {
        o.maxRuntime = need();
      } else if (name === "--run-at") {
        o.runAt = need();
      } else if (name === "--wait-on") {
        o.waitOn = need();
      } else if (name === "--shell") {
        o.shell = true;
      } else if (name === "--slot") {
        o.slots.push(need());
      } else if (name === "--acp") {
        o.acp = need();
      } else if (name === "--prompt") {
        o.prompt = need();
      } else if (name === "--registry") {
        o.registry = need();
      } else if (name === "--permission") {
        o.permission = need();
        if (o.permission !== "allow" && o.permission !== "reject") {
          fail("enqueue --permission: must be allow or reject");
        }
      } else if (name === "--follow") {
        o.follow = true;
      } else {
        fail("enqueue: unknown option " + t);
      }
    }
    cmd = valuePart;
    if (o.acp !== null) {
      // ACP lane: no command remainder; the agent comes from the registry.
      if (o.cwd === null || o.prompt === null) {
        fail("enqueue --acp: --cwd and --prompt are required");
      }
      if (cmd.length > 0) {
        fail("enqueue --acp: no command expected");
      }
      // resolved here so an unknown agent fails now, not in the daemon later
      const registry = o.registry === null ? null : path.resolve(o.registry);
      let argv: string[] = [];
      try {
        argv = resolveAgentCommand(o.acp, registry);
      } catch (e) {
        fail("enqueue --acp: " + (e instanceof Error ? e.message : String(e)));
      }
      const missing = missingCommand(o.acp, argv[0]);
      if (missing !== null) {
        process.stderr.write("warning: " + missing + "; the job fails unless the daemon finds it\n");
      }
      const payload: q.Payload = { cmd: [], cwd: path.resolve(o.cwd), repo: null, slots: null, session: null };
      const r = payload as unknown as Record<string, unknown>;
      r["agent"] = o.acp;
      r["prompt"] = o.prompt;
      if (registry !== null) {
        r["registry"] = registry;
      }
      r["permission"] = o.permission === null ? acpPermission() : o.permission;
      const cap = maxRuntimeS(o.maxRuntime);
      const jid = q.enqueue(db, payload, o.priority, o.maxAttempts, runAtSecs(o.runAt), cap > 0 ? cap : null, "acp");
      if (o.waitOn !== null) {
        q.waitOn(db, jid, o.waitOn);
      }
      await enqueued(db, jid, o.follow);
      return;
    }
    if (o.permission !== null) {
      fail("enqueue --permission: only applies to --acp jobs");
    }
    if (cmd.length === 0) {
      fail("enqueue: no command given");
    }
    if (o.shell && cmd.length !== 1) {
      fail('enqueue --shell: pass the command as ONE quoted string, e.g. --shell -- \'sh -c "echo hi"\'');
    }
    const payload: q.Payload = { cmd: o.shell ? cmd[0] : cmd, cwd: o.cwd, repo: null, slots: null, session: null };
    if (o.repo !== null) {
      payload.repo = o.repo;
    }
    if (o.slots.length > 0) {
      payload.slots = o.slots;
    }
    const cap = maxRuntimeS(o.maxRuntime);
    const jid = q.enqueue(db, payload, o.priority, o.maxAttempts, runAtSecs(o.runAt), cap > 0 ? cap : null);
    if (o.waitOn !== null) {
      q.waitOn(db, jid, o.waitOn);
    }
    await enqueued(db, jid, o.follow);
  } else if (verb === "wait") {
    let jidText: string | null = null;
    let timeoutS: number | null = null;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--timeout") {
        i = i + 1;
        timeoutS = i < rest.length ? parseDurationSecs(rest[i]) : null;
        if (timeoutS === null) {
          fail("wait --timeout: expected a duration such as 90s, 15m or 2h");
        }
      } else if (t.startsWith("--")) {
        fail("wait: unknown argument " + t);
      } else {
        jidText = t;
      }
    }
    const jid = Number(jidText);
    if (jidText === null || !Number.isInteger(jid)) {
      fail("wait: a job id is required");
    }
    if (q.getJob(db, jid) === null) {
      fail("no job " + jidText);
    }
    process.exit(await waitForJob(db, jid, timeoutS));
  } else if (verb === "acp") {
    await acpVerb(rest);
  } else if (verb === "status") {
    let jidText: string | null = null;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--self") {
        const v = env("JOB_ID");
        if (!v) {
          fail("status --self: COORDINATE_JOB_ID (or FLEET_JOB_ID) is not set");
        }
        jidText = v;
      } else {
        jidText = t;
      }
    }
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
      for (const r of rows) {
        const cells = [r["id"], r["status"], r["attempts"], r["max_attempts"], r["waiting_on"], r["payload"]];
        const line = cells.map((v) => (v === null || v === undefined ? "" : String(v))).join("\t");
        process.stdout.write(line + "\n");
      }
    }
  } else if (verb === "jobs") {
    const query: JobQuery = { sort: "id", asc: false };
    let asJson = false;
    let watch = false;
    const parseList = (v: string): string[] => v.split(",").map((s) => s.trim()).filter((s) => s !== "");
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      const eq = t.indexOf("=");
      const name = eq === -1 ? t : t.slice(0, eq);
      const inline = eq === -1 ? null : t.slice(eq + 1);
      const need = (): string => {
        if (inline !== null) return inline;
        i = i + 1;
        if (i >= rest.length) fail("jobs: argument " + name + ": expected one value");
        return rest[i];
      };
      if (name === "--status") {
        query.status = parseList(need());
      } else if (name === "--kind") {
        query.kind = parseList(need());
      } else if (name === "--search") {
        query.search = need();
      } else if (name === "--sort") {
        const v = need() as SortKey;
        if (["id", "created", "priority", "status", "runtime"].indexOf(v) === -1) {
          fail("jobs --sort: must be one of id, created, priority, status, runtime");
        }
        query.sort = v;
      } else if (name === "--asc") {
        query.asc = true;
      } else if (name === "--desc") {
        query.asc = false;
      } else if (name === "--limit") {
        const n = Number(need());
        if (!Number.isInteger(n) || n < 0) {
          fail("jobs --limit: must be a non-negative integer");
        }
        query.limit = n;
      } else if (name === "--json") {
        asJson = true;
      } else if (name === "--watch") {
        watch = true;
      } else {
        fail("jobs: unknown argument " + t);
      }
    }
    if (asJson && watch) {
      fail("jobs: --json and --watch cannot be combined");
    }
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
  } else if (verb === "logs") {
    // The captured output of a job's attempts. The files live in the state
    // directory; the metadata that links job, attempt and paths is durable.
    let jidText: string | null = null;
    let attemptFilter: number | null = null;
    let follow = false;
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--attempt") {
        attemptFilter = Number(rest[++i]);
        if (!Number.isInteger(attemptFilter)) {
          fail("logs --attempt: must be an integer");
        }
      } else if (t === "--follow") {
        follow = true;
      } else if (t === "--json") {
        asJson = true;
      } else if (t.startsWith("--")) {
        fail("logs: unknown argument " + t);
      } else {
        jidText = t;
      }
    }
    if (jidText === null) {
      fail("logs: a job id is required");
    }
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
  } else if (verb === "why") {
    // Explain the job's live state from the current rows, not from history.
    let jidText: string | null = null;
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--json") {
        asJson = true;
      } else if (t.startsWith("--")) {
        fail("why: unknown argument " + t);
      } else {
        jidText = t;
      }
    }
    if (jidText === null) {
      fail("why: a job id is required");
    }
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
  } else if (verb === "health") {
    // One fixed summary object for scripts and panels.
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--json") {
        asJson = true;
      } else {
        fail("health: unknown argument " + rest[i]);
      }
    }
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
        process.stdout.write("slot " + s.key + ": " + String(s.cost) + "/" + String(s.limit) + "\n");
      }
    }
  } else if (verb === "wait-on") {
    const ok = q.waitOn(db, Number(rest[0]), rest[1]);
    if (!ok) {
      fail("job " + rest[0] + " not parkable");
    }
  } else if (verb === "release") {
    const ids = q.release(db, rest[0]);
    if (ids.length > 0) {
      process.stdout.write(ids.join("\n") + "\n");
    }
  } else if (verb === "cancel") {
    const ok = q.cancel(db, Number(rest[0]));
    if (!ok) {
      fail("job " + rest[0] + " not cancellable");
    }
  } else if (verb === "lease") {
    // Weighted semaphore leases with FIFO waits (surfaces-design.md). Open to
    // any process on the machine, job or not: the default owner is the parent
    // process of this CLI call, so a shim or hook that stays alive while the
    // tool runs keeps the lease; a dead owner is reaped within one poll cycle
    // of the next acquirer and the TTL is the final backstop.
    const sub = rest[0];
    if (sub === "acquire") {
      let key: string | null = null;
      let cost = 1;
      let waitDur: string | null = null;
      let owner: string | null = null;
      for (let i = 1; i < rest.length; i++) {
        const t = rest[i];
        if (t === "--cost") {
          cost = parseIntArg(rest[++i], "--cost");
        } else if (t === "--wait") {
          waitDur = rest[++i];
        } else if (t === "--owner") {
          owner = rest[++i];
        } else if (t.startsWith("--cost=")) {
          cost = parseIntArg(t.slice(7), "--cost");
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
        fail("lease acquire --cost: must be a positive integer");
      }
      const { slotLimit } = await import("./config.ts");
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
  } else if (verb === "run") {
    // Enforcement adapter (surfaces-design.md): wrap a heavy tool run in a
    // lease. The command is classified with the same table the daemon uses;
    // unmatched commands run directly, so the wrapper is safe to apply
    // broadly. This process stays alive for the whole run — it is the lease
    // owner and the babysitter, refreshing the grant until the tool exits.
    let waitDur: string | null = null;
    let forceKey: string | null = null;
    let forceCost: number | null = null;
    let shellStr: string | null = null;
    let failFast = false;
    let seatLabel: string | null = null;
    const cmd: string[] = [];
    {
      let i = 0;
      for (; i < rest.length; i++) {
        const t = rest[i];
        if (t === "--wait") {
          waitDur = rest[++i];
        } else if (t === "--key") {
          forceKey = rest[++i];
        } else if (t === "--cost") {
          forceCost = parseIntArg(rest[++i], "--cost");
        } else if (t === "--fail-fast") {
          // Fail immediately when the slot is full instead of queueing for it.
          // The seat wrapper needs this: a provider that cannot get a seat
          // should surface a start error to its caller, not hang the spawn.
          failFast = true;
        } else if (t === "--label") {
          seatLabel = rest[++i];
        } else if (t === "--shell") {
          i = i + 1;
          if (i >= rest.length) {
            fail("run --shell: expected one string");
          }
          shellStr = rest[i];
          i = i + 1;
          break;
        } else if (t === "--") {
          i = i + 1;
          break;
        } else if (!t.startsWith("--")) {
          break;
        } else {
          fail("run: unknown option " + t);
        }
      }
      for (; i < rest.length; i++) {
        cmd.push(rest[i]);
      }
    }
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
    let cost = forceCost === null ? 1 : forceCost;
    if (key === null && argv0 !== null) {
      const resolved = tc.which(argv0);
      const m = tc.matchToolClass(resolved === null ? argv0 : resolved);
      if (m !== null) {
        key = tc.toolSlotKey(m.cls, tc.projectKey(null));
        cost = forceCost === null ? m.cost : forceCost;
      }
    }
    const runChild = async (): Promise<number> => {
      const cp = await import("node:child_process");
      const proc =
        shellStr !== null
          ? cp.spawn(process.platform === "win32" ? "cmd.exe" : "/bin/sh", [process.platform === "win32" ? "/c" : "-c", shellStr], { stdio: "inherit" })
          : cp.spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
      // A host stops a session by signalling this process. Pass that on and wait
      // for the tool to exit, so the grant is released and the run is recorded.
      const forward = (sig: "SIGTERM" | "SIGHUP"): void => {
        const pid = proc.pid;
        if (pid !== undefined) {
          try {
            process.kill(pid, sig);
          } catch {
            // already gone
          }
        }
      };
      process.on("SIGTERM", () => forward("SIGTERM"));
      process.on("SIGHUP", () => forward("SIGHUP"));
      // a terminal interrupt already reaches the tool through the process group
      process.on("SIGINT", () => {});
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
    const program = shellStr !== null ? "sh" : path.basename(cmd[0]);
    const refused = (reason: string): void => {
      q.emit(db, null, "run_refused", { key, cost, label: seatLabel, cmd: program, reason });
    };
    if (cost > limit) {
      refused("ungrantable");
      process.stderr.write(JSON.stringify({ error: "ungrantable", key, cost, limit }) + "\n");
      process.exit(4);
    }
    const owner = "pid:" + process.pid;
    q.registerEntity(db, owner, "process", null);
    let grantId: string | null = q.acquireLease(db, key, owner, cost);
    if (grantId === null && failFast) {
      refused("full");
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
          refused("timeout");
          process.stderr.write(JSON.stringify({ error: "timeout", key, wait_id: waitId }) + "\n");
          process.exit(3);
        }
        if (w.state === "cancelled") {
          refused("cancelled");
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
    }, Math.max(1000, Math.floor(q.LEASE_S * 1000 / 3)));
    q.emit(db, null, "run_started", { grant_id: grantId, key, cost, label: seatLabel, cmd: program });
    const startedAt = Date.now() / 1000;
    const code = await runChild();
    q.emit(db, null, "run_ended", { grant_id: grantId, key, duration_s: Date.now() / 1000 - startedAt, exit_code: code });
    clearInterval(refresh);
    if (grantId !== null) {
      q.releaseLease(db, grantId);
    }
    process.exit(code);
  } else if (verb === "send") {
    // coordinate send <owner> <message> [--kind K] [--dedupe K] [--at WHEN] [--from F]
    if (rest.length < 2) {
      fail("send: usage coordinate send <owner> <message> [--kind K] [--dedupe K] [--at WHEN] [--from F]");
    }
    const owner = rest[0];
    const text = rest[1];
    let kind = "message";
    let dedupe: string | null = null;
    let at: string | null = null;
    let from: string | null = null;
    for (let i = 2; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--kind") kind = rest[++i];
      else if (t === "--dedupe") dedupe = rest[++i];
      else if (t === "--at") at = rest[++i];
      else if (t === "--from") from = rest[++i];
      else fail("send: unknown argument " + t);
    }
    const id = q.sendMessage(db, owner, kind, { text }, from, dedupe, runAtSecs(at));
    if (id === null) {
      process.stderr.write(JSON.stringify({ error: "dedupe", detail: "a message with this dedupe key already exists" }) + "\n");
      process.exit(4);
    }
    process.stdout.write(String(id) + "\n");
  } else if (verb === "inbox") {
    // coordinate inbox [owner] [--self] [--peek] [--all] [--follow] [--ack ID]
    const jobId = env("JOB_ID");
    const self = jobId ? "job:" + jobId : "pid:" + String(process.ppid);
    const acks: number[] = [];
    let owner: string | null = null;
    let peek = false;
    let includeFuture = false;
    let followInbox = false;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--self") {
        owner = self;
      } else if (t === "--ack") {
        const id = Number(rest[++i]);
        if (!Number.isInteger(id) || id <= 0) {
          fail("inbox --ack: give a message id");
        }
        acks.push(id);
      } else if (t === "--peek") {
        peek = true;
      } else if (t === "--all") {
        includeFuture = true;
      } else if (t === "--follow") {
        followInbox = true;
      } else if (!t.startsWith("--")) {
        owner = t;
      } else {
        fail("inbox: unknown argument " + t);
      }
    }
    // Reading or acknowledging another owner's mail is allowed (the boundary is
    // cooperative), and recorded so it shows up in `events`.
    if (acks.length > 0) {
      for (const id of acks) {
        const to = q.ackMessage(db, id);
        if (to === null) {
          fail("inbox --ack: no live message " + String(id));
        }
        q.emit(db, null, "message_acked", { message_id: id, owner: to, by: self });
      }
      return;
    }
    if (owner === null) {
      owner = self;
    }
    if (owner !== self) {
      q.emit(db, null, "inbox_read_foreign", { owner: owner, reader: self, consumed: !peek });
    }
    const seen: Record<number, boolean> = {};
    const printMsgs = (): void => {
      const msgs = q.inboxMessages(db, owner as string, !peek, includeFuture);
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
  } else if (verb === "agent") {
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
  } else if (verb === "events") {
    // JSONL event tail: list once, or poll MAX(id) with --follow (matches Python CLI).
    let follow = false;
    let since = 0;
    let jobFilter: number | null = null;
    let kinds: string | null = null;
    let search: string | null = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--follow") {
        follow = true;
      } else if (rest[i] === "--since") {
        since = Number(rest[++i]);
      } else if (rest[i] === "--job") {
        jobFilter = Number(rest[++i]);
      } else if (rest[i] === "--kind") {
        kinds = rest[++i];
      } else if (rest[i] === "--search") {
        search = rest[++i];
      } else {
        fail("events: unknown argument " + rest[i]);
      }
    }
    let last = since;
    const printRows = (rows: { id: number; ts: number; job_id: number | null; kind: string; data: string }[]) => {
      for (const r of rows) {
        last = r.id;
        const line = { id: r.id, ts: r.ts, job_id: r.job_id, kind: r.kind, data: r.data ? JSON.parse(r.data) : {} };
        process.stdout.write(JSON.stringify(line) + "\n");
      }
    };
    const fetchRows = (): { id: number; ts: number; job_id: number | null; kind: string; data: string }[] => {
      const recs = queryEvents(db, { job: jobFilter, kind: kinds === null ? null : kinds.split(",").map((s) => s.trim()).filter((s) => s !== ""), sinceId: last, search: search });
      return recs.map((rec) => ({ id: rec.id, ts: rec.ts, job_id: rec.job_id, kind: rec.kind, data: JSON.stringify(rec.data) }));
    };
    printRows(fetchRows());
    // oxlint-disable-next-line no-unmodified-loop-condition -- follow mode is an intentional forever-loop ended by signals
    while (follow) {
      printRows(fetchRows());
      await new Promise((res) => setTimeout(res, 500));
    }
  } else if (verb === "forward") {
    const { forward } = await import("./forwarder.ts");
    const o: import("./forwarder.ts").ForwardOpts = { exec: "", since: null };
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--exec") o.exec = rest[++i];
      else if (t === "--machine") o.machine = rest[++i];
      else if (t === "--interval") o.interval = Number(rest[++i]);
      else if (t === "--cursor") o.cursor = rest[++i];
      else if (t === "--since") o.since = Number(rest[++i]);
      else if (t === "--kinds") o.kinds = rest[++i];
      else if (t === "--once") o.once = true;
      else if (t === "-v" || t === "--verbose") o.verbose = true;
      else fail("forward: unknown argument " + t);
    }
    if (!o.exec) fail("forward: --exec is required");
    await forward(o);
  } else if (verb === "doctor") {
    const { run } = await import("./doctor.ts");
    run();
  } else if (verb === "setup") {
    // Report what is wired up; change something only for the flags given.
    const opts = { service: false, guard: false, seats: false, guardMode: null as string | null, dryRun: false };
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === "--service") opts.service = true;
      else if (t === "--guard") opts.guard = true;
      else if (t === "--seats") opts.seats = true;
      else if (t === "--all") {
        opts.service = true;
        opts.guard = true;
        opts.seats = true;
      } else if (t === "--guard-mode") {
        i = i + 1;
        const mode = i < rest.length ? rest[i] : "";
        if (mode !== "warn" && mode !== "block") {
          fail("setup --guard-mode: expected warn or block");
        }
        opts.guardMode = mode;
      } else if (t === "--dry-run") opts.dryRun = true;
      else if (t === "--json") asJson = true;
      else fail("setup: unknown argument " + t);
    }
    if (opts.guardMode !== null && !opts.guard) {
      fail("setup: --guard-mode needs --guard or --all");
    }
    const adoption = await import("./adoption.ts");
    // with --json, stdout carries only the report
    const say = (text: string): void => {
      if (asJson) {
        process.stderr.write(text);
      } else {
        process.stdout.write(text);
      }
    };
    let ok = true;
    if (opts.guard) {
      const args: string[] = [];
      if (opts.guardMode !== null) {
        args.push("--mode", opts.guardMode);
      }
      if (opts.dryRun) {
        args.push("--dry-run");
      }
      say("guard hook:\n");
      ok = adoption.runInstaller("coordinate-guard-install", args, say) && ok;
    }
    if (opts.seats) {
      if (!fs.existsSync(adoption.t3SettingsPath())) {
        say("seats: no T3 settings at " + adoption.t3SettingsPath() + "; skipped\n");
      } else {
        say("seat wrapper:\n");
        ok = adoption.runInstaller("coordinate-seat-install", opts.dryRun ? ["--dry-run"] : [], say) && ok;
      }
    }
    // last, because a failed service install ends the process
    if (opts.service) {
      const svc = await import("./service.ts");
      const running = q.liveDaemonPid(db);
      if (process.platform === "win32") {
        say("service: not supported on Windows; skipped\n");
      } else if (fs.existsSync(svc.unitPath())) {
        say("service: already installed at " + svc.unitPath() + "\n");
      } else if (running !== null) {
        say("service: a daemon is already running (pid " + running + "); stop it, then run `coordinate service install`\n");
      } else if (opts.dryRun) {
        say("service: would install " + svc.unitPath() + " and start the daemon\n");
      } else if (asJson) {
        fail("setup: install the service without --json (use `coordinate service install`)");
      } else {
        svc.cmdInstall([]);
      }
    }
    const components = adoption.inspect();
    const daemon = q.liveDaemonPid(db);
    const next: string[] = [];
    if (daemon === null) {
      next.push("coordinate daemon   (or `coordinate setup --service` to start it on login)");
    }
    for (const c of components) {
      if (c.fix !== null && c.name !== "service") {
        next.push(c.fix + "   (preview with --dry-run)");
      }
    }
    next.push(adoption.exampleCommand());
    next.push("coordinate metrics");
    if (asJson) {
      process.stdout.write(JSON.stringify({ v: 1, daemon_pid: daemon, components, next }) + "\n");
    } else {
      const line = (ready: boolean, name: string, detail: string): void => {
        process.stdout.write((ready ? "ready " : "todo  ") + name.padEnd(11) + detail + "\n");
      };
      line(daemon !== null, "daemon", daemon === null ? "not running, so queued jobs do not start" : "running (pid " + daemon + ")");
      for (const c of components) {
        line(c.ready, c.name, c.detail);
      }
      process.stdout.write("next:\n");
      for (const n of next) {
        process.stdout.write("  " + n + "\n");
      }
    }
    if (!ok || components.some((c) => !c.ok)) {
      process.exit(1);
    }
  } else if (verb === "service") {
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
  } else if (verb === "cap") {
    // Runtime cap control. The values live in the queue DB, so the daemon
    // picks them up on its next claim: raising the cap frees queued jobs
    // immediately, lowering it never interrupts the jobs already running.
    const action = rest[0] === undefined ? "show" : rest[0];
    if (action === "show") {
      if (rest.length > 1) {
        fail("cap show: takes no arguments");
      }
      const running = (
        q.qAll(db, "SELECT COUNT(*) AS c FROM jobs WHERE status='running'", []) as { c: number }[]
      )[0].c;
      process.stdout.write(
        JSON.stringify({
          machine_cap: q.machineCap(db),
          repo_cap: q.repoCap(db),
          running: running,
          // The daemon records its machine name in the queue DB on claim, so
          // this reports the daemon's identity even when this CLI process has
          // no COORDINATE_MACHINE in its env (e.g. over ssh). The CLI's own
          // name is only a fallback for a queue no daemon has claimed yet.
          machine: q.recordedMachine(db) ?? q.MACHINE,
        }) + "\n",
      );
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
      const running = (
        q.qAll(db, "SELECT COUNT(*) AS c FROM jobs WHERE status='running'", []) as { c: number }[]
      )[0].c;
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
        q.setCap(db, q.SETTING_MACHINE_CAP, machineCapValue);
      }
      if (repoCapValue !== null) {
        q.setCap(db, q.SETTING_REPO_CAP, repoCapValue);
      }
      process.stdout.write(
        JSON.stringify({
          machine_cap: q.machineCap(db),
          repo_cap: q.repoCap(db),
          running: running,
          // The daemon records its machine name in the queue DB on claim, so
          // this reports the daemon's identity even when this CLI process has
          // no COORDINATE_MACHINE in its env (e.g. over ssh). The CLI's own
          // name is only a fallback for a queue no daemon has claimed yet.
          machine: q.recordedMachine(db) ?? q.MACHINE,
        }) + "\n",
      );
    } else {
      fail("cap: action must be show or set");
    }
  } else if (verb === "tui") {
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
  } else if (verb === "audit") {
    // Ground truth on which resident sessions coordinate admitted. Report-only:
    // it never signals a process and never changes a lease (design section 5).
    // --json emits one record per row plus a summary object; the default is a
    // human table. --drift-only narrows the output to the unseated rows.
    let asJson = false;
    let driftOnly = false;
    for (const t of rest) {
      if (t === "--json") {
        asJson = true;
      } else if (t === "--drift-only") {
        driftOnly = true;
      } else {
        fail("audit: unknown argument " + t);
      }
    }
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
  } else if (verb === "prune") {
    let dryRun = false;
    let vacuum = false;
    let olderThan: number | null = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--dry-run") {
        dryRun = true;
      } else if (rest[i] === "--vacuum") {
        vacuum = true;
      } else if (rest[i] === "--older-than") {
        i = i + 1;
        olderThan = i < rest.length ? parseDurationSecs(rest[i]) : null;
        if (olderThan === null || olderThan <= 0) {
          fail("prune --older-than: expected a duration above zero, such as 12h or 30d");
        }
      } else {
        fail("prune: unknown argument " + rest[i]);
      }
    }
    const ttl = olderThan === null ? retentionTtlS() : olderThan;
    if (ttl <= 0) {
      fail("prune: retention is off in config.toml; pass --older-than");
    }
    const { prune } = await import("./retention.ts");
    const counts = prune(db, Date.now() / 1000 - ttl, dryRun);
    if (vacuum && !dryRun) {
      db.exec("VACUUM");
    }
    process.stdout.write(
      JSON.stringify({
        v: 1,
        dry_run: dryRun,
        older_than_s: ttl,
        jobs: counts.jobs,
        events: counts.events,
        log_files: counts.log_files,
        messages: counts.messages,
        waits: counts.waits,
        spawn_audit: counts.spawn_audit,
      }) + "\n",
    );
  } else if (verb === "metrics") {
    let window = "7d";
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--json") {
        asJson = true;
      } else if (rest[i] === "--since") {
        i = i + 1;
        window = i < rest.length ? rest[i] : "";
      } else {
        fail("metrics: unknown argument " + rest[i]);
      }
    }
    const windowS = window === "all" ? null : parseDurationSecs(window);
    if (window !== "all" && (windowS === null || windowS <= 0)) {
      fail("metrics --since: expected a duration such as 24h or 7d, or all");
    }
    const { collectMetrics, renderMetrics } = await import("./metrics.ts");
    const report = collectMetrics(db, windowS);
    process.stdout.write(asJson ? JSON.stringify(report) + "\n" : renderMetrics(report, window));
  } else if (verb === "stats") {
    process.stdout.write(JSON.stringify(q.stats(db)) + "\n");
  } else if (verb === "dead") {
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
  } else {
    fail("unknown verb: " + verb);
  }
}

main().catch((e) => {
  if (e instanceof ConfigError) {
    fail("coordinate: " + e.message);
  }
  fail(String(e instanceof Error ? e.message : e));
});
