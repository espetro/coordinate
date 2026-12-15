// The triage TUI: TTY guard, the tui app driven through createTestApp (the
// same view/keys runApp runs), and the external-command hooks. The mutations
// go through the same queue operations as the CLI, so the tests assert on the
// events they emit.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createTestApp } from "tui";
import "koffi";
import "@cutils/sqlite/node-binding";
import { createTuiApp, initialState, buildQuery, expandHook, tuiHooks } from "../src/tui.ts";
import * as q from "../src/queue.ts";
import { queryJobs } from "../src/readmodel.ts";

let counter = 0;

function rig() {
  counter += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-tui-"));
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("COORDINATE_") || k.startsWith("FLEET_")) delete env[k];
  }
  env["COORDINATE_DB"] = path.join(dir, "queue.db");
  env["COORDINATE_MACHINE"] = "surfaces-p4";
  env["XDG_STATE_HOME"] = path.join(dir, "state");
  env["XDG_CONFIG_HOME"] = path.join(dir, "conf");
  return { dir, env };
}

function cli(r, ...args) {
  const p = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "bin", "coordinate.ts"), ...args], {
    env: r.env,
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

function dbOf(r) {
  // point this test process at the rig DB before q.connect() resolves the path
  process.env["COORDINATE_DB"] = r.env["COORDINATE_DB"];
  process.env["XDG_STATE_HOME"] = r.env["XDG_STATE_HOME"];
  process.env["XDG_CONFIG_HOME"] = r.env["XDG_CONFIG_HOME"];
  process.env["COORDINATE_MACHINE"] = r.env["COORDINATE_MACHINE"];
  return q.connect();
}

function appOf(db, hooks = {}, columns = 100, rows = 30) {
  const tui = createTuiApp(db, hooks, { quit: () => {} });
  const app = createTestApp({
    view: tui.view,
    keys: tui.keys,
    columns,
    rows,
    mouse: true,
  });
  app.settle();
  return { app, state: tui.state };
}

test("tui refuses to run when stdout is not a TTY", async () => {
  const r = rig();
  try {
    cli(r, "enqueue", "--cwd", "/tmp", "--", "true");
    const out = cli(r, "tui");
    assert.notEqual(out.status, 0, "the TUI must fail without a TTY");
    assert.ok(out.stderr.includes("not a terminal"), "clear stderr: " + out.stderr);
    assert.equal(out.stdout, "", "no escape sequences may reach a pipe");
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("tui exits on q inside a pty", { timeout: 15000 }, async () => {
  if (process.platform === "win32" || spawnSync("sh", ["-c", "command -v script"]).status !== 0) {
    return;
  }
  const r = rig();
  try {
    const shq = (s) => "'" + String(s).split("'").join("'\\''") + "'";
    const bin = path.join(import.meta.dirname, "..", "bin", "coordinate.ts");
    const wrapper = path.join(r.dir, "run-tui.sh");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec " + shq(process.execPath) + " " + shq(bin) + " tui\n");
    fs.chmodSync(wrapper, 0o755);
    const scriptCmd =
      process.platform === "darwin"
        ? "script -q /dev/null " + shq(wrapper)
        : "script -q -e -c " + shq(wrapper) + " /dev/null";
    const started = Date.now();
    const p = spawnSync("sh", ["-c", "(sleep 1; printf q) | " + scriptCmd], {
      env: r.env,
      encoding: "utf8",
      timeout: 8000,
    });
    const elapsed = Date.now() - started;
    assert.equal(p.error, null, "the TUI did not exit after q: " + String(p.error));
    assert.equal(p.status, 0, "pty run failed: " + p.stderr + "\n" + p.stdout);
    // Regression guard: the TUI must stay alive until q arrives. A handler
    // that resolves early lets main() exit the process after the first frame,
    // which also exits 0 — so the status alone cannot tell the two apart.
    assert.ok(elapsed >= 900, "the TUI exited before q was sent (" + String(elapsed) + "ms)");
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("the table navigates and confirmed mutations go through the queue", async () => {
  const r = rig();
  try {
    const a = Number(cli(r, "enqueue", "--cwd", "/tmp", "--shell", "--", "echo one").stdout.trim());
    const b = Number(cli(r, "enqueue", "--cwd", "/tmp", "--shell", "--", "echo two").stdout.trim());
    const db = dbOf(r);
    const { app, state } = appOf(db);
    const rows = queryJobs(db, buildQuery(initialState()));
    assert.equal(rows.length, 2);
    // jobs sort id desc, so the selection starts at the newest job (b)
    assert.equal(rows[0].id, b);
    assert.equal(state.selectedId, b);
    // j/k move the highlight through the table api
    app.press("j");
    app.settle();
    assert.equal(state.selectedId, a);
    app.press("k");
    app.settle();
    assert.equal(state.selectedId, b);
    // x opens the confirm dialog; y confirms and q.cancel emits the event
    app.press("x");
    app.settle();
    assert.equal(state.dialog, "confirm");
    assert.equal(state.confirmAction, "cancel");
    app.press("y");
    app.settle();
    assert.equal(state.dialog, null);
    const rec = queryJobs(db, { status: ["failed"] });
    assert.equal(rec.length, 1);
    assert.equal(rec[0].id, b);
    const evs = (q.qAll(db, "SELECT kind FROM events WHERE job_id=?", [b]) as any[]);
    assert.ok(evs.some((e) => e.kind === "cancelled"), "cancel must emit the cancelled event");
    // retry on the failed job: shift+r opens the same dialog
    const { app: app2, state: state2 } = appOf(db);
    app2.press("shift+r");
    app2.settle();
    assert.equal(state2.dialog, "confirm");
    assert.equal(state2.confirmAction, "retry");
    app2.press("y");
    app2.settle();
    const again = queryJobs(db, { status: ["queued"] });
    assert.ok(again.some((j) => j.id === b), "retry must requeue the failed job");
    assert.ok((q.qAll(db, "SELECT kind FROM events WHERE job_id=?", [b]) as any[]).some((e) => e.kind === "requeued"));
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("filter, sort and state drive the shared JobQuery", async () => {
  const r = rig();
  try {
    cli(r, "enqueue", "--cwd", "/tmp", "--shell", "--", "echo NEEDLE");
    cli(r, "enqueue", "--cwd", "/var", "--shell", "--", "echo other");
    const db = dbOf(r);
    const { app, state } = appOf(db);
    // / focuses the filter field; typing narrows the shared query
    app.press("/");
    app.settle();
    app.type("needle");
    app.settle();
    assert.equal(state.filter, "needle");
    assert.equal(queryJobs(db, buildQuery(state)).length, 1);
    const screen = app.screen().join("\n");
    assert.ok(screen.includes("echo NEEDLE"), "the matching row is drawn");
    assert.ok(!screen.includes("echo other"), "the non-matching row is filtered out");
    // enter returns the focus to the table
    app.press("enter");
    app.settle();
    assert.equal(app.focused().startsWith("jobs"), true, "focus returned to the table");
    // f and s cycle the state and sort selects' values
    const s0 = state.sortIdx;
    app.press("s");
    app.settle();
    assert.equal(state.sortIdx, (s0 + 1) % 5);
    app.press("f");
    app.settle();
    assert.deepEqual(buildQuery(state).status, ["queued"]);
    app.press("f");
    app.settle();
    assert.deepEqual(buildQuery(state).status, ["running"]);
    // the state select itself changes the same state through the UI
    assert.equal(app.focus("state"), true);
    app.press("enter");
    app.settle();
    app.press("down");
    app.settle();
    app.press("enter");
    app.settle();
    assert.deepEqual(buildQuery(state).status, ["waiting"]);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("the release dialog releases through q.release", async () => {
  const r = rig();
  try {
    const id = Number(cli(r, "enqueue", "--wait-on", "golive", "--cwd", "/tmp", "--", "true").stdout.trim());
    const db = dbOf(r);
    const { app, state } = appOf(db);
    app.press("e");
    app.settle();
    assert.equal(state.dialog, "release");
    assert.equal(app.focus("release-event"), true, "the event field takes the focus");
    app.type("golive");
    app.settle();
    app.press("enter");
    app.settle();
    assert.equal(state.dialog, null);
    const rec = queryJobs(db, {});
    assert.equal(rec[0].status, "queued", "the released job must leave waiting");
    assert.ok((q.qAll(db, "SELECT kind FROM events WHERE job_id=?", [id]) as any[]).some((e) => e.kind === "released"));
    // escape cancels the prompt without touching the queue
    cli(r, "enqueue", "--wait-on", "golive2", "--cwd", "/tmp", "--", "true");
    const { app: app2, state: state2 } = appOf(db);
    app2.press("e");
    app2.settle();
    app2.press("escape");
    app2.settle();
    assert.equal(state2.dialog, null);
    assert.equal(state2.releaseName, "");
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("enter opens the details dialog and escape closes it", async () => {
  const r = rig();
  try {
    cli(r, "enqueue", "--cwd", "/tmp/coord detail", "--shell", "--", "echo detailme");
    const db = dbOf(r);
    const { app, state } = appOf(db);
    app.press("enter");
    app.settle();
    assert.equal(state.dialog, "details");
    const screen = app.screen().join("\n");
    assert.ok(screen.includes("coord detail"), "the details dialog shows the payload");
    app.press("escape");
    app.settle();
    assert.equal(state.dialog, null);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("hooks substitute safe quoted tokens and pass job JSON on stdin", async () => {
  const r = rig();
  try {
    const id = Number(cli(r, "enqueue", "--cwd", "/tmp/w space", "--repo", "r'1", "--shell", "--", "echo hi").stdout.trim());
    const db = dbOf(r);
    const rec = queryJobs(db, { sort: "id" })[0];
    const expanded = expandHook("open {id} --at {cwd} --repo {repo} --state {status}", rec);
    assert.ok(expanded.includes("'/tmp/w space'"), "cwd must be shell quoted: " + expanded);
    assert.ok(expanded.includes("'r'\\''1'"), "quotes must be escaped: " + expanded);
    // a real hook writes what it saw; the app runs it on its bound key
    const script = path.join(r.dir, "hook.sh");
    fs.writeFileSync(script, "cat > " + path.join(r.dir, "hook.out") + "\nenv > " + path.join(r.dir, "hook.env") + "\n");
    fs.chmodSync(script, 0o755);
    const { app } = appOf(db, { h: expanded + " ; sh " + script });
    app.press("h");
    app.settle();
    const seen = fs.readFileSync(path.join(r.dir, "hook.out"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(seen[0].id, id);
    assert.equal(seen[0].payload.cwd, "/tmp/w space");
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("config [tui] hooks parse as a table of command strings", async () => {
  const r = rig();
  try {
    fs.mkdirSync(path.join(r.dir, "conf", "coordinate"), { recursive: true });
    fs.writeFileSync(
      path.join(r.dir, "conf", "coordinate", "config.toml"),
      '[tui]\nw = "codex open {id}"\n',
    );
    const out = cli(r, "health");
    assert.equal(out.status, 0, "a valid [tui] section must not break other verbs: " + out.stderr);
    process.env["XDG_CONFIG_HOME"] = r.env["XDG_CONFIG_HOME"];
    const hooks = tuiHooks();
    assert.equal(hooks.w, "codex open {id}");
    delete process.env["XDG_CONFIG_HOME"];
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("the screen shows the header, toolbar, table and drawn key help", async () => {
  const r = rig();
  try {
    cli(r, "enqueue", "--cwd", "/tmp", "--shell", "--", "echo visible");
    const db = dbOf(r);
    const { app } = appOf(db);
    const screen = app.screen().join("\n");
    assert.ok(screen.includes("coordinate"), "a header naming the tool");
    assert.ok(screen.includes("1 job"), "the row count");
    assert.ok(screen.includes("STATUS") && screen.includes("COMMAND"), "the table header");
    assert.ok(screen.includes("echo visible"), "the row");
    assert.ok(screen.includes("filter jobs"), "the always-visible filter field");
    assert.ok(screen.includes("quit"), "the drawn keybinding help");
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
