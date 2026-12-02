// Pure-data declaration of the coordinate CLI surface: every verb, its
// one-line summary, args and options. src/help.ts renders this into the
// help screens and src/main.ts dispatches on it. No imports, no logic:
// the module must stay compilable by scriptc and tree-shakeable.

// API-SWAP: when @cutils/cli 0.9.0 lands these records feed ProgramSpec/
// CommandSpec directly (help{sections,showGlobalOptions,theme}, examples and
// learnMore fields become native; the parity strings below move into
// per-option error text or disappear with the library's own messages).

export interface VerbOption {
  // long option name without the leading dashes
  name: string;
  // value placeholder, or null for a boolean flag
  metavar: string | null;
  description: string;
  // set when the error text for this option must keep its argparse-style
  // wording; the 0.9.0 swap re-checks these against library-generated errors
  parity?: string;
}

export interface VerbArg {
  name: string;
  description: string;
  optional?: boolean;
  variadic?: boolean;
}

export interface Verb {
  name: string;
  summary: string;
  args?: VerbArg[];
  options?: VerbOption[];
  usage?: string;
  examples?: string[];
  // sub-verbs, when the verb is a group node
  subs?: Verb[];
}

export const ROOT_SUMMARY = "a durable job queue for agents and tools on one machine";

export const LEARN_MORE = "Full reference and guides: https://coordinated.pages.dev/docs/cli";

const enqueueOptions: VerbOption[] = [
  { name: "cwd", metavar: "DIR", description: "working directory for the job" },
  { name: "repo", metavar: "KEY", description: "per-repo cap key (default: cwd; an empty value skips the key)" },
  { name: "priority", metavar: "N", description: "higher numbers claim first (default 0)", parity: 'enqueue --priority: invalid int value: "x"' },
  { name: "max-attempts", metavar: "N", description: "starts allowed after lease expiries (default 3)", parity: 'enqueue --max-attempts: invalid int value: "x"' },
  { name: "max-runtime", metavar: "DUR", description: "execution-time cap, e.g. 15m, 2h, 90s (0 = unbounded; default comes from [defaults] max_runtime in config.toml)", parity: 'enqueue --max-runtime: bad duration "x" (use e.g. 90s, 15m, 2h)' },
  { name: "run-at", metavar: "WHEN", description: "earliest start, as a delay (30s, 15m, 2h) or an ISO timestamp (2026-11-23T18:00:00Z); the job stays queued until then" },
  { name: "wait-on", metavar: "EVENT", description: "park the job immediately on this event id" },
  { name: "slot", metavar: "KEY", description: "extra tool-level slot key (repeatable), e.g. --slot tool:vitest" },
  { name: "lane", metavar: "NAME", description: "budget lane to claim ([lanes] config); defaults to the job kind when a lane of that name exists" },
  { name: "registry", metavar: "NAME", description: "agent registry to resolve --acp against" },
  { name: "acp", metavar: "AGENT", description: "enqueue an acp agent-session job instead of a command", parity: "enqueue --acp: --cwd and --prompt are required" },
  { name: "prompt", metavar: "TEXT", description: "the agent prompt, for --acp jobs" },
  { name: "shell", metavar: null, description: "cmd is ONE string, stored and run verbatim via sh -c", parity: "enqueue --shell: pass the command as ONE quoted string, e.g. --shell -- 'sh -c \"echo hi\"'" },
];

export const VERBS: Verb[] = [
  {
    name: "enqueue",
    summary: "adds a job and prints its id",
    usage: "coordinate enqueue [options] -- <command...>",
    args: [{ name: "command", description: "the command to run, after --", variadic: true }],
    options: enqueueOptions,
    examples: [
      "coordinate enqueue --cwd /tmp -- ls -la",
      'coordinate enqueue --shell -- \'sh -c "echo hi"\'',
      "coordinate enqueue --acp codex --cwd ~/prj --prompt 'review the diff'",
    ],
  },
  {
    name: "status",
    summary: "shows one job as JSON, or every job as tab-separated rows",
    usage: "coordinate status [<id> | --self]",
    args: [{ name: "id", description: "job id", optional: true }],
    options: [{ name: "self", metavar: null, description: "the job whose id is in COORDINATE_JOB_ID" }],
  },
  {
    name: "jobs",
    summary: "lists jobs as a human table, or v1 machine records with --json",
    usage: "coordinate jobs [--status a,b] [--kind a,b] [--search TEXT] [--sort id|created|priority|status|runtime] [--asc|--desc] [--limit N] [--json] [--watch]",
    options: [
      { name: "status", metavar: "a,b", description: "filter by status list" },
      { name: "kind", metavar: "a,b", description: "filter by job kind list" },
      { name: "search", metavar: "TEXT", description: "substring search over metadata" },
      { name: "sort", metavar: "KEY", description: "one of id, created, priority, status, runtime (default id, descending)", parity: "jobs --sort: must be one of id, created, priority, status, runtime" },
      { name: "asc", metavar: null, description: "ascending sort" },
      { name: "desc", metavar: null, description: "descending sort (default)" },
      { name: "limit", metavar: "N", description: "cap the number of rows", parity: "jobs --limit: must be a non-negative integer" },
      { name: "json", metavar: null, description: "one v1 job JSON object per line (see docs/machine-schema.md)" },
      { name: "watch", metavar: null, description: "repaint the human table every second" },
    ],
  },
  {
    name: "wait-on",
    summary: "parks a job until an event is released",
    usage: "coordinate wait-on <id> <event>",
    args: [
      { name: "id", description: "job id" },
      { name: "event", description: "event id to wait on" },
    ],
  },
  {
    name: "release",
    summary: "queues every job parked on an event",
    usage: "coordinate release <event>",
    args: [{ name: "event", description: "event id to release" }],
  },
  {
    name: "cancel",
    summary: "cancels a job",
    usage: "coordinate cancel <id>",
    args: [{ name: "id", description: "job id" }],
  },
  {
    name: "run",
    summary: "runs a command under a tool lease",
    usage: "coordinate run [--wait DUR] [--key KEY] [--cost N] [--fail-fast] [--label TEXT] [--shell STR] -- <cmd...>",
    options: [
      { name: "wait", metavar: "DUR", description: "max time to wait for the slot" },
      { name: "key", metavar: "KEY", description: "force the lease key" },
      { name: "cost", metavar: "N", description: "lease cost (default: the tool class cost or 1)" },
      { name: "fail-fast", metavar: null, description: "exit 4 when the slot is full instead of waiting" },
      { name: "label", metavar: "TEXT", description: "seat label for audit output" },
      { name: "shell", metavar: "STR", description: "run ONE string via sh -c" },
    ],
    examples: ["coordinate run --fail-fast -- cargo test"],
  },
  {
    name: "lease",
    summary: "weighted semaphore leases with FIFO waits (no daemon needed)",
    subs: [
      {
        name: "acquire",
        summary: "acquire units of a key, or queue for them",
        usage: "coordinate lease acquire <key> [--cost N] [--wait DUR] [--owner ID]",
        args: [{ name: "key", description: "lease key, e.g. tool:vitest" }],
        options: [
          { name: "cost", metavar: "N", description: "units to acquire (default 1)" },
          { name: "wait", metavar: "DUR", description: "max time to wait; exit 3 on timeout" },
          { name: "owner", metavar: "ID", description: "owner id (default pid:<ppid>)" },
        ],
      },
      { name: "release", summary: "release a grant early", usage: "coordinate lease release <grant-id>", args: [{ name: "grant-id", description: "grant id" }] },
      { name: "refresh", summary: "extend a grant's TTL", usage: "coordinate lease refresh <grant-id>", args: [{ name: "grant-id", description: "grant id" }] },
      { name: "cancel", summary: "cancel a queued wait", usage: "coordinate lease cancel <wait-id>", args: [{ name: "wait-id", description: "wait id" }] },
      { name: "list", summary: "print live leases as NDJSON", usage: "coordinate lease list" },
      { name: "waits", summary: "print queued waits as NDJSON", usage: "coordinate lease waits" },
    ],
  },
  {
    name: "send",
    summary: "delivers a message to an owner's inbox",
    usage: "coordinate send <owner> <message> [--kind K] [--dedupe K] [--at WHEN] [--from F]",
    args: [
      { name: "owner", description: "agent:<name>, job:<id> or pid:<n>" },
      { name: "message", description: "message text" },
    ],
    options: [
      { name: "kind", metavar: "K", description: "message kind (default message)" },
      { name: "dedupe", metavar: "K", description: "drop repeats of this key" },
      { name: "at", metavar: "WHEN", description: "deliver after a delay or ISO timestamp" },
      { name: "from", metavar: "F", description: "sender id" },
    ],
  },
  {
    name: "inbox",
    summary: "prints an owner's inbox as NDJSON",
    usage: "coordinate inbox [<owner>] [--self] [--peek] [--all] [--follow]",
    args: [{ name: "owner", description: "agent:<name>, job:<id> or pid:<n>", optional: true }],
    options: [
      { name: "self", metavar: null, description: "this job or process" },
      { name: "peek", metavar: null, description: "do not mark messages as read" },
      { name: "all", metavar: null, description: "include future deliveries" },
      { name: "follow", metavar: null, description: "keep polling for new messages" },
    ],
  },
  {
    name: "agent",
    summary: "resident agent registry",
    subs: [
      { name: "register", summary: "register an agent", usage: "coordinate agent register <name> [--ttl S]", args: [{ name: "name", description: "agent name" }], options: [{ name: "ttl", metavar: "S", description: "seconds before the registration lapses (default 60)" }] },
      { name: "heartbeat", summary: "refresh an agent's registration", usage: "coordinate agent heartbeat <name>", args: [{ name: "name", description: "agent name" }] },
      { name: "list", summary: "print registered entities as NDJSON", usage: "coordinate agent list" },
      { name: "unregister", summary: "remove an agent", usage: "coordinate agent unregister <name>", args: [{ name: "name", description: "agent name" }] },
    ],
  },
  {
    name: "logs",
    summary: "prints the captured stdout and stderr of a job's attempts",
    usage: "coordinate logs <id> [--attempt N] [--json] [--follow]",
    args: [{ name: "id", description: "job id" }],
    options: [
      { name: "attempt", metavar: "N", description: "read that attempt instead of the newest", parity: "logs --attempt: must be an integer" },
      { name: "json", metavar: null, description: "one machine record per attempt (paths and byte counts)" },
      { name: "follow", metavar: null, description: "tail new output" },
    ],
  },
  {
    name: "why",
    summary: "explains a job's live state: blockers, next step, log pointers",
    usage: "coordinate why <id> [--json]",
    args: [{ name: "id", description: "job id" }],
    options: [{ name: "json", metavar: null, description: "the machine record" }],
  },
  {
    name: "health",
    summary: "prints a fixed queue summary for scripts and panels",
    usage: "coordinate health [--json]",
    options: [{ name: "json", metavar: null, description: "one JSON object" }],
  },
  {
    name: "stats",
    summary: "prints the job count per state as JSON",
    usage: "coordinate stats",
  },
  {
    name: "cap",
    summary: "runtime cap control",
    subs: [
      { name: "show", summary: "print caps, running count and machine as JSON (the default action)", usage: "coordinate cap show" },
      {
        name: "set",
        summary: "write the machine or repo cap",
        usage: "coordinate cap set [--machine-cap N] [--repo-cap N] [--force]",
        options: [
          { name: "machine-cap", metavar: "N", description: "max running jobs on this machine", parity: 'cap set --machine-cap: invalid int value: "x"' },
          { name: "repo-cap", metavar: "N", description: "max running jobs per repo key", parity: 'cap set --repo-cap: invalid int value: "x"' },
          { name: "force", metavar: null, description: "accept lowering below the running count" },
        ],
      },
    ],
  },
  {
    name: "events",
    summary: "prints the event log as JSONL, or follows it",
    usage: "coordinate events [--follow] [--since ID] [--job ID] [--kind a,b] [--search TEXT]",
    options: [
      { name: "follow", metavar: null, description: "keep polling" },
      { name: "since", metavar: "ID", description: "start after this event id" },
      { name: "job", metavar: "ID", description: "only this job's events" },
      { name: "kind", metavar: "a,b", description: "filter by kind list" },
      { name: "search", metavar: "TEXT", description: "substring search over metadata" },
    ],
  },
  {
    name: "forward",
    summary: "runs a command for each event",
    usage: "coordinate forward --exec CMD [--machine NAME] [--interval N] [--cursor FILE] [--since ID] [--kinds a,b] [--once] [-v]",
    options: [
      { name: "exec", metavar: "CMD", description: "command to run per event (required)", parity: "forward: --exec is required" },
      { name: "machine", metavar: "NAME", description: "only events from this machine" },
      { name: "interval", metavar: "N", description: "poll interval in seconds" },
      { name: "cursor", metavar: "FILE", description: "cursor file path" },
      { name: "since", metavar: "ID", description: "start after this event id" },
      { name: "kinds", metavar: "a,b", description: "filter by kind list" },
      { name: "once", metavar: null, description: "drain once and exit" },
      { name: "verbose", metavar: null, description: "log what is forwarded (alias -v)" },
    ],
  },
  {
    name: "dead",
    summary: "requeues failed and dead jobs",
    subs: [
      {
        name: "retry",
        summary: "requeue one job, or all of them with --all",
        usage: "coordinate dead retry <id> | --all",
        args: [{ name: "id", description: "job id", optional: true }],
        options: [{ name: "all", metavar: null, description: "requeue every failed and dead job, cancelled included" }],
      },
    ],
  },
  {
    name: "audit",
    summary: "classifies resident agent sessions; report-only",
    usage: "coordinate audit [--json] [--drift-only]",
    options: [
      { name: "json", metavar: null, description: "one record per row plus a summary object" },
      { name: "drift-only", metavar: null, description: "only the unseated rows" },
    ],
  },
  {
    name: "tui",
    summary: "the interactive triage screen (needs a TTY on stdout)",
    usage: "coordinate tui",
  },
  {
    name: "doctor",
    summary: "prints a health report for this CLI install",
    usage: "coordinate doctor",
  },
  {
    name: "daemon",
    summary: "runs the claim loop on this machine",
    usage: "coordinate daemon [restart]",
    args: [{ name: "action", description: "restart: hand off to the current binary", optional: true }],
  },
  {
    name: "service",
    summary: "installs or inspects the daemon as a user service",
    subs: [
      { name: "install", summary: "install the user service unit", usage: "coordinate service install [--force]", options: [{ name: "force", metavar: null, description: "overwrite a differing unit" }] },
      { name: "uninstall", summary: "stop and remove the unit", usage: "coordinate service uninstall" },
      { name: "status", summary: "report installed, enabled and running state", usage: "coordinate service status" },
    ],
  },
  {
    name: "version",
    summary: "prints the CLI version",
    usage: "coordinate version",
  },
];

export function findVerb(name: string): Verb | null {
  for (let i = 0; i < VERBS.length; i++) {
    if (VERBS[i].name === name) {
      return VERBS[i];
    }
  }
  return null;
}
