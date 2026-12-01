// `coordinate setup`, the doctor rows and the installer scripts it runs. Every
// config file lives in the rig's temp directory; the service is only previewed.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { BIN, ROOT, rig, cli, one } from "./parity/helpers.mjs";

const skip = process.platform === "win32" ? "installer scripts need sh and python3" : false;

function device() {
  const r = rig();
  const claude = path.join(r.dir, "claude.json");
  const t3 = path.join(r.dir, "t3.json");
  // a launch command with a space in its path, as under "Application Support"
  const appDir = path.join(r.dir, "app dir");
  fs.mkdirSync(appDir);
  const agent = path.join(appDir, "agent");
  fs.writeFileSync(agent, '#!/bin/sh\necho "agent ran $*"\n', { mode: 0o755 });
  // stands in for the installed binary when a shim runs
  const coordinate = path.join(r.dir, "coordinate");
  fs.writeFileSync(coordinate, '#!/bin/sh\nexec "' + process.execPath + '" "' + BIN + '" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(claude, JSON.stringify({ theme: "dark" }, null, 2) + "\n");
  fs.writeFileSync(
    t3,
    JSON.stringify({ providerInstances: { maki: { driver: "acpRegistry", config: { commandPath: agent } } } }, null, 2) + "\n",
  );
  Object.assign(r.env, {
    HOME: r.dir,
    COORDINATE_SCRIPTS_DIR: path.join(ROOT, "scripts"),
    COORDINATE_CLAUDE_SETTINGS: claude,
    COORDINATE_T3_SETTINGS: t3,
    COORDINATE_BIN: coordinate,
  });
  const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  return { r, claude, t3, agent, read };
}

function report(r) {
  const p = cli(r, "setup", "--json");
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout);
  const by = Object.fromEntries(out.components.map((c) => [c.name, c]));
  return { ...out, by };
}

test("setup reports what is missing and changes nothing", { skip }, () => {
  const d = device();
  const before = [fs.readFileSync(d.claude, "utf8"), fs.readFileSync(d.t3, "utf8")];
  const m = report(d.r);
  assert.equal(m.v, 1);
  assert.equal(m.daemon_pid, null);
  assert.equal(m.by.guard.ready, false);
  assert.equal(m.by.guard.fix, "coordinate setup --guard");
  assert.equal(m.by.seats.fix, "coordinate setup --seats");
  assert.ok(m.next.includes("coordinate metrics"));
  const preview = cli(d.r, "setup", "--all", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /would-install/);
  assert.match(preview.stdout, /^todo +daemon +not running/m);
  assert.deepEqual([fs.readFileSync(d.claude, "utf8"), fs.readFileSync(d.t3, "utf8")], before);
});

test("guard and seats install, keep the original command and uninstall cleanly", { skip, timeout: 60000 }, () => {
  const d = device();
  const first = cli(d.r, "setup", "--guard", "--seats");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const hooks = d.read(d.claude).hooks.PreToolUse;
  assert.equal(hooks.length, 1);
  assert.equal(d.read(d.claude).theme, "dark");
  assert.ok(fs.existsSync(d.claude + ".coordinate.bak"));
  const shim = d.read(d.t3).providerInstances.maki.config.commandPath;
  assert.match(shim, /t3-shims[/\\]maki$/);

  let m = report(d.r);
  assert.equal(m.by.guard.ready, true);
  assert.match(m.by.guard.detail, /claude blocks/);
  assert.equal(m.by.seats.ready, true);

  // the shim takes a seat and passes arguments through to the original command
  const run = spawnSync(shim, ["a b"], { env: d.r.env, encoding: "utf8", timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /agent ran a b/);
  assert.equal(one(d.r, "SELECT COUNT(*) AS n FROM events WHERE kind='run_started'").n, 1);

  // the hook command is runnable as written
  const hook = spawnSync("/bin/sh", ["-c", hooks[0].hooks[0].command], {
    env: d.r.env,
    input: JSON.stringify({ tool_input: { command: "kimi -p hi" } }),
    encoding: "utf8",
  });
  assert.equal(hook.status, 2, hook.stderr);
  assert.match(hook.stderr, /coordinate enqueue --acp/);

  // a second run changes nothing and still remembers what it replaced
  const again = cli(d.r, "setup", "--guard", "--seats");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(d.read(d.claude).hooks.PreToolUse.length, 1);
  const marker = path.join(d.r.env.XDG_STATE_HOME, "coordinate", "seat-wrapper.json");
  assert.equal(d.read(marker).providers.maki.from, d.agent);

  // even without the marker, the original is read back from the shim
  fs.unlinkSync(marker);
  const off = spawnSync(path.join(ROOT, "scripts", "coordinate-seat-install"), ["--uninstall"], { env: d.r.env, encoding: "utf8" });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(d.read(d.t3).providerInstances.maki.config.commandPath, d.agent);
  assert.equal(fs.existsSync(shim), false);
  const unhook = spawnSync(path.join(ROOT, "scripts", "coordinate-guard-install"), ["--uninstall"], { env: d.r.env, encoding: "utf8" });
  assert.equal(unhook.status, 0, unhook.stderr);
  m = report(d.r);
  assert.equal(m.by.guard.ready, false);
  assert.equal(m.by.seats.ready, false);
});

test("warn mode is reported, and doctor lists the same components", { skip }, () => {
  const d = device();
  const p = cli(d.r, "setup", "--guard", "--guard-mode", "warn");
  assert.equal(p.status, 0, p.stderr);
  assert.match(report(d.r).by.guard.detail, /claude warns/);
  const doctor = cli(d.r, "doctor");
  assert.equal(doctor.status, 0, doctor.stdout);
  for (const name of ["service", "agents", "guard", "seats", "retention"]) {
    assert.match(doctor.stdout, new RegExp("^ok +" + name + ": ", "m"));
  }
});

test("setup rejects unknown and incomplete flags", () => {
  const r = rig();
  assert.equal(cli(r, "setup", "--nope").status, 1);
  assert.equal(cli(r, "setup", "--guard-mode", "warn").status, 1);
});
