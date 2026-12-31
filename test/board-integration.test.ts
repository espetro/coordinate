// Board integration test: the daemon must keep working when a board is
// configured but slow or unreachable. This is the test that catches the bug
// where the board's network round trip blocks the local claim loop.
//
// The board stand-in is a real HTTP server that accepts the connection and
// never answers, which is the worst case: a connection-refused fails fast
// and would not stall anything.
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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-board-integration-")));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("COORDINATE_") && !k.startsWith("FLEET_") && v !== undefined) env[k] = v;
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

// A board that accepts the connection and never answers. Every request hangs
// until the client gives up.
async function hangingBoard(): Promise<{ url: string; close: () => void; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    // Deliberately never respond: the socket stays open.
    void req;
    void res;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    url: "http://127.0.0.1:" + String(port) + "/api/board",
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
    hits: () => hits,
  };
}

// The daemon must claim and run local jobs even when the board accepts the
// connection and never answers. The board loop runs in its own fiber, so the
// local loop never blocks on the round trip.
test("the daemon claims local jobs with a hanging board", { timeout: 60000 }, async () => {
  const r = rig();
  const board = await hangingBoard();
  r.env["BOARD_URL"] = board.url;
  r.env["BOARD_TIMEOUT_MS"] = "60000"; // the board will hang for the whole test
  r.env["COORDINATE_CAP"] = "2";
  try {
    const id = Number(cli(r, "enqueue", "--shell", "--", "echo hi").stdout.trim());
    startDaemon(r);
    const settled = await waitFor(() => jobStatus(r, id) === "done" || jobStatus(r, id) === "failed", 20000);
    assert.ok(settled, "the job never ran: status is " + jobStatus(r, id));
    assert.equal(jobStatus(r, id), "done", "the job should have run to completion");
    assert.ok(board.hits() > 0, "the daemon should have tried to reach the board");
  } finally {
    await cleanup(r);
    board.close();
  }
});

// With no board configured at all, nothing changes: the daemon is the daemon
// it was before the bridge existed.
test("the daemon runs with no board configured", { timeout: 60000 }, async () => {
  const r = rig();
  delete r.env["BOARD_URL"];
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

// `coordinate board status` works without a board: it says so plainly
// instead of failing.
test("board status reports no board when none is configured", () => {
  const r = rig();
  delete r.env["BOARD_URL"];
  const out = cli(r, "board", "status");
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout) as { configured: boolean };
  assert.equal(parsed.configured, false);
});

// The board CLI refuses to claim without a board, with a message that says
// what to set.
test("board claim refuses without a board url", () => {
  const r = rig();
  delete r.env["BOARD_URL"];
  const out = cli(r, "board", "claim");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /COORDINATE_BOARD_URL/);
});
