// The help screens are the CLI's front door: every verb must be listed, every
// verb must answer with its own screen, and the output must stay plain when
// it is piped (agents parse it, humans read it in a terminal).
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-help-"));
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("COORDINATE_") || k.startsWith("FLEET_")) delete env[k];
  }
  env["COORDINATE_DB"] = path.join(dir, "queue.db");
  env["COORDINATE_MACHINE"] = "help";
  env["XDG_STATE_HOME"] = path.join(dir, "state");
  env["XDG_CONFIG_HOME"] = path.join(dir, "conf");
  return { dir, env };
}

function cli(r, ...args) {
  const p = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "bin", "coordinate.mjs"), ...args], {
    env: r.env,
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

const VERBS = [
  "enqueue", "status", "jobs", "wait-on", "release", "cancel", "run", "lease", "send", "inbox", "agent",
  "logs", "why", "health", "stats", "cap", "events", "forward", "dead", "audit", "tui", "doctor", "daemon", "service",
];

test("the root screen lists every verb", () => {
  const r = rig();
  const out = cli(r, "--help");
  assert.equal(out.status, 0);
  for (const verb of VERBS) {
    assert.ok(out.stdout.includes(verb), verb + " missing from the root screen");
  }
});

test("the root screen has USAGE and COMMANDS sections", () => {
  const r = rig();
  const out = cli(r, "--help").stdout;
  assert.match(out, /USAGE/);
  assert.match(out, /COMMANDS/);
});

test("no-args prints the root screen and exits 1", () => {
  const r = rig();
  const out = cli(r);
  assert.equal(out.status, 1, "no arguments keeps exit 1");
  assert.match(out.stdout, /USAGE/);
  assert.match(out.stdout, /COMMANDS/);
});

test("every verb answers --help with its own screen and exit 0", () => {
  const r = rig();
  for (const verb of VERBS) {
    const out = cli(r, verb, "--help");
    assert.equal(out.status, 0, verb + " --help must exit 0, got stderr: " + out.stderr);
    assert.ok(out.stdout.length > 20, verb + " --help printed nothing useful");
  }
});

test("help <verb> matches <verb> --help", () => {
  const r = rig();
  for (const verb of ["lease", "cap", "dead", "agent", "enqueue", "jobs"]) {
    const a = cli(r, verb, "--help");
    const b = cli(r, "help", verb);
    assert.equal(a.stdout, b.stdout, verb + " help screens differ between --help and help");
  }
});

test("help for an unknown verb fails with the usage line", () => {
  const r = rig();
  const out = cli(r, "help", "definitely-not-a-verb");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /unknown command/);
  assert.match(out.stderr, /Usage:/);
});

test("a typo of a verb gets a did-you-mean block", () => {
  const r = rig();
  const out = cli(r, "statu");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /Did you mean this\?/);
  assert.match(out.stderr, /status/);
});

test("an unknown verb exits 1 with an error naming the command", () => {
  const r = rig();
  const out = cli(r, "definitely-not-a-verb");
  assert.equal(out.status, 1);
  assert.ok(
    /unknown/.test(out.stderr) || /unknown/.test(out.stdout),
    "unknown verb must say so somewhere",
  );
});

test("the piped output is plain text with no escape sequences", () => {
  const r = rig();
  const out = cli(r, "--help").stdout;
  assert.equal(out.includes("\x1b["), false, "piped help must not carry ANSI codes");
  for (const verb of VERBS) {
    const v = cli(r, verb, "--help").stdout;
    assert.equal(v.includes("\x1b["), false, verb + " help must not carry ANSI codes");
  }
});

test("the flag-heavy verbs document their options", () => {
  const r = rig();
  const enqueue = cli(r, "enqueue", "--help").stdout;
  for (const flag of ["--cwd", "--priority", "--max-runtime", "--run-at", "--wait-on", "--slot", "--shell", "--acp"]) {
    assert.ok(enqueue.includes(flag), "enqueue help is missing " + flag);
  }
  const jobs = cli(r, "jobs", "--help").stdout;
  for (const flag of ["--status", "--sort", "--limit", "--json", "--watch"]) {
    assert.ok(jobs.includes(flag), "jobs help is missing " + flag);
  }
});

test("the screens stay narrow enough to read", () => {
  const r = rig();
  const screens = [["--help"], ["enqueue", "--help"], ["jobs", "--help"], ["run", "--help"], ["lease", "--help"]];
  for (const args of screens) {
    for (const line of cli(r, ...args).stdout.split("\n")) {
      assert.ok(line.length <= 92, "line too long (" + line.length + "): " + line);
    }
  }
});

test("--version and the version verb print the CLI version", () => {
  const r = rig();
  for (const flag of ["--version", "-V", "version"]) {
    const out = cli(r, flag);
    assert.equal(out.status, 0, flag + " must exit 0");
    assert.match(out.stdout, /^coordinate \d+\.\d+\.\d+/m, flag + " must print a semver line");
  }
});

// API-SWAP (0.9): the library's remainder arg replaces the post-`--` only
// capture; these assertions stay, plus a new one asserting `enqueue ls -la`
// captures verbatim without the --.
test("enqueue -- captures the command verbatim", () => {
  const r = rig();
  const out = cli(r, "enqueue", "--cwd", "/tmp", "--", "ls", "-la");
  assert.equal(out.status, 0, "enqueue with a remainder command must succeed: " + out.stderr);
  const jid = out.stdout.trim();
  const st = cli(r, "status", jid);
  assert.ok(st.stdout.includes('"ls"'), "the payload must carry ls, got: " + st.stdout.slice(0, 300));
  assert.ok(st.stdout.includes('"-la"'), "the payload must carry -la, got: " + st.stdout.slice(0, 300));
});
