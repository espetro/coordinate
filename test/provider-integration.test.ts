// Provider integration test: the daemon must keep working when a provider is
// configured but slow or unreachable. This is the test that catches the bug
// where the provider's round trip blocks the local claim loop.
//
// The provider here is an adapter process that accepts the request and never
// answers, which is the worst case: a provider that fails fast would not
// stall anything. No vendor is involved.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import "koffi";
import "@cutils/sqlite/node-binding";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "coordinate.ts");

function rig() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-integration-")));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("COORDINATE_") && !k.startsWith("FLEET_") && !k.startsWith("BOARD_") && v !== undefined) env[k] = v;
  }
  Object.assign(env, {
    COORDINATE_DB: path.join(dir, "queue.db"),
    COORDINATE_CONFIG: path.join(dir, "config.toml"),
    COORDINATE_MACHINE: "parity",
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "conf"),
  });
  return { dir, env, db: env.COORDINATE_DB, daemons: [] };
}

function cli(r, ...args) {
  const p = spawnSync(process.execPath, [BIN, ...args], { env: r.env, encoding: "utf8", timeout: 30000 });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

function startDaemon(r) {
  const logPath = path.join(r.dir, "daemon.log");
  const fd = fs.openSync(logPath, "w");
  const child = spawn(process.execPath, [BIN, "daemon"], { env: r.env, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  const d = { child, logPath, exited: false };
  child.once("exit", () => {
    d.exited = true;
  });
  r.daemons.push(d);
  return d;
}

async function waitFor(pred, ms, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((res) => setTimeout(res, step));
  }
  return pred();
}

async function cleanup(r) {
  for (const d of r.daemons) {
    if (!d.exited) {
      d.child.kill("SIGTERM");
    }
  }
  for (const d of r.daemons) {
    await waitFor(() => d.exited, 5000);
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
}

function jobStatus(r, id) {
  const out = cli(r, "status", String(id));
  const parsed = JSON.parse(out.stdout) as { status: string };
  return parsed.status;
}

// An adapter that accepts the request and never answers. Every call hangs
// until the client gives up.
function silentAdapter(dir: string): { file: string } {
  const file = path.join(dir, "silent-adapter.mjs");
  fs.writeFileSync(file, "process.stdin.setEncoding(\"utf8\");\nprocess.stdin.on(\"data\", () => {});\n", "utf8");
  return { file };
}

// The daemon must claim and run local jobs even when the provider accepts the
// request and never answers. The provider loop runs in its own fiber, so the
// local loop never blocks on the round trip.
test("the daemon claims local jobs with a hanging provider", { timeout: 60000 }, async () => {
  const r = rig();
  const adapter = silentAdapter(r.dir);
  r.env["COORDINATE_PROVIDER"] = "fake";
  r.env["COORDINATE_PROVIDER_COMMAND"] = JSON.stringify([process.execPath, adapter.file]);
  r.env["COORDINATE_CAP"] = "2";
  try {
    const id = Number(cli(r, "enqueue", "--shell", "--", "echo hi").stdout.trim());
    startDaemon(r);
    const settled = await waitFor(() => jobStatus(r, id) === "done" || jobStatus(r, id) === "failed", 20000);
    assert.ok(settled, "the job never ran: status is " + jobStatus(r, id));
    assert.equal(jobStatus(r, id), "done", "the job should have run to completion");
  } finally {
    await cleanup(r);
  }
});

// With no provider configured at all, nothing changes: the daemon is the
// daemon it was before the provider surface existed.
test("the daemon runs with no provider configured", { timeout: 60000 }, async () => {
  const r = rig();
  delete r.env["COORDINATE_PROVIDER"];
  try {
    const id = Number(cli(r, "enqueue", "--shell", "--", "echo hi").stdout.trim());
    startDaemon(r);
    const settled = await waitFor(() => jobStatus(r, id) === "done" || jobStatus(r, id) === "failed", 20000);
    assert.ok(settled, "the job never ran");
    assert.equal(jobStatus(r, id), "done");
  } finally {
    await cleanup(r);
  }
});

// `coordinate provider status` works without a provider: it says so plainly
// instead of failing.
test("provider status reports no provider when none is configured", () => {
  const r = rig();
  delete r.env["COORDINATE_PROVIDER"];
  const out = cli(r, "provider", "status");
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout) as { configured: boolean };
  assert.equal(parsed.configured, false);
});

// The provider CLI refuses to claim without a provider, with a message that
// says what to set.
test("provider claim refuses without a provider", () => {
  const r = rig();
  delete r.env["COORDINATE_PROVIDER"];
  const out = cli(r, "provider", "claim");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /COORDINATE_PROVIDER/);
});

// The daemon claims work through the provider protocol, runs it, and settles
// it. The adapter is a script that answers claim, renew and settle calls, so
// this exercises the whole bridge without a vendor.
test("the daemon claims and settles work through a provider", { timeout: 60000 }, async () => {
  const r = rig();
  const dir = r.dir;
  const events = path.join(dir, "provider-events.jsonl");
  const adapter = path.join(dir, "adapter.mjs");
  fs.writeFileSync(
    adapter,
    `
import * as fs from "node:fs";
const events = ${JSON.stringify(events)};
let buffer = "";
let claimed = false;
function log(kind, data) {
  fs.appendFileSync(events, JSON.stringify({ kind, data }) + "\\n");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const req = JSON.parse(line);
    log("request", req);
    if (req.method === "claimReady") {
      if (claimed) {
        process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: null }) + "\\n");
      } else {
        claimed = true;
        process.stdout.write(JSON.stringify({
          v: 1,
          id: req.id,
          result: {
            task: { id: "task-1", state: "ready", epoch: 1, owner: null, needs: [], claimUntil: null, result: null, reason: null, labels: {}, text: "echo provider-work" },
            claim: { epoch: 1, token: "tok", until: new Date(Date.now() + 900000).toISOString() },
          },
        }) + "\\n");
      }
    } else if (req.method === "renew") {
      process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: new Date(Date.now() + 900000).toISOString() }) + "\\n");
    } else if (req.method === "complete" || req.method === "fail" || req.method === "release") {
      process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: null }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: [] }) + "\\n");
    }
  }
});
`,
    "utf8",
  );
  r.env["COORDINATE_PROVIDER"] = "fake";
  r.env["COORDINATE_PROVIDER_COMMAND"] = JSON.stringify([process.execPath, adapter]);
  r.env["COORDINATE_CAP"] = "2";
  r.env["COORDINATE_PROVIDER_LEASE"] = "30";
  try {
    startDaemon(r);
    // Wait for the claimed job to finish.
    const done = await waitFor(() => {
      if (!fs.existsSync(events)) return false;
      const lines = fs.readFileSync(events, "utf8").split("\n").filter(Boolean);
      return lines.some((l) => {
        const parsed = JSON.parse(l);
        return parsed.kind === "request" && parsed.data.method === "complete";
      });
    }, 30000);
    assert.ok(done, "the provider never got a complete call");
    // The task is recorded as settled.
    const out = cli(r, "provider", "tasks");
    const rows = out.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const task = rows.find((row) => row.task === "task-1");
    assert.notEqual(task, undefined, "the provider task should be recorded");
    assert.equal(task.state, "completed");
  } finally {
    await cleanup(r);
  }
});
