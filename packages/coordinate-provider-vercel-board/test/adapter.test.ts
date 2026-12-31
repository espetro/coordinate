// The adapter test: spawns the compiled adapter, talks to it over the
// newline-delimited JSON protocol, and drives it against a fake Board fixture.
// This exercises the NDJSON transport, the protocol mapping, the epoch/token
// fencing, and the claim_lost signal without a real Board dependency.

import { test } from "node:test";
import * as assert from "node:assert";
import * as path from "node:path";
import * as fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { startFixture } from "./fixture.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const ADAPTER = path.join(ROOT, "dist", "adapter.js");

// The adapter is spawned as a compiled file, so the build has to exist before
// the tests run. Without this check a missing build looks like a hung adapter:
// the child dies on startup, every request waits out its timeout, and the
// suite takes minutes to fail instead of failing at once.
if (!fs.existsSync(ADAPTER)) {
  throw new Error(
    "the adapter is not built at " + ADAPTER + "; build it with: pnpm -C packages/coordinate-provider-vercel-board build",
  );
}

function envWithFixture(fixtureUrl: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env["BOARD_URL"] = fixtureUrl;
  return env;
}

async function runAdapterRequest(
  adapter: ReturnType<typeof spawn>,
  method: string,
  params: Record<string, unknown>
): Promise<{ result?: unknown; error?: { code: string; message: string; claimLost: boolean; status?: number } }> {
  return await new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1_000_000);
    const req = JSON.stringify({ v: 1, id, method, params }) + "\n";
    const timeout = setTimeout(() => {
      reject(new Error("adapter request timed out"));
    }, 5000);
    const onData = (chunk: Buffer) => {
      const line = chunk.toString("utf8").trim();
      if (line === "") return;
      try {
        const resp = JSON.parse(line) as { v: 1; id: number; result?: unknown; error?: { code: string; message: string; claimLost: boolean; status?: number } };
        if (resp.id === id) {
          clearTimeout(timeout);
          adapter.stdout?.off("data", onData);
          if (resp.error) resolve({ error: resp.error });
          else resolve({ result: resp.result });
        }
      } catch {
        // Ignore non-JSON lines.
      }
    };
    adapter.stdout?.on("data", onData);
    adapter.once("exit", (code: number | null) => {
      clearTimeout(timeout);
      adapter.stdout?.off("data", onData);
      reject(new Error("the adapter exited (code " + String(code) + ") before answering"));
    });
    adapter.stdin?.write(req);
  });
}

test("adapter claimReady returns a task and claim", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const res = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!res.error, "claimReady must not error: " + JSON.stringify(res.error));
    const result = res.result as { task: { id: string; state: string; text: string }; claim: { epoch: number; token: string; until: string } };
    assert.ok(result !== undefined);
    assert.ok(result.task !== null);
    assert.equal(result.task.id, "adapter-task-1");
    assert.equal(result.task.state, "claimed");
    assert.equal(result.task.text, "echo adapter-work");
    assert.ok(result.claim.epoch >= 1);
    assert.ok(result.claim.token.length > 0);
    assert.ok(result.claim.until.length > 0);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter claimReady returns null when no task is ready", async () => {
  const fixture = await startFixture({ ready: false });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const res = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!res.error, "claimReady must not error: " + JSON.stringify(res.error));
    assert.equal(res.result, null);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter list returns the task", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const res = await runAdapterRequest(adapter, "list", { channel: "work/", limit: 10 });
    assert.ok(!res.error, "list must not error: " + JSON.stringify(res.error));
    const tasks = res.result as Array<{ id: string; state: string }>;
    assert.ok(Array.isArray(tasks));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, "adapter-task-1");
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter renew extends the claim", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const claimRes = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes.error);
    const claimed = claimRes.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };
    const untilBefore = claimed.claim.until;

    const res = await runAdapterRequest(adapter, "renew", { taskId: claimed.task.id, claim: claimed.claim, lease: 60 });
    assert.ok(!res.error, "renew must not error: " + JSON.stringify(res.error));
    const newUntil = res.result as string;
    assert.ok(newUntil.length > 0);
    assert.notEqual(newUntil, untilBefore);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter release gives the task back", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const claimRes = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes.error);
    const claimed = claimRes.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };

    const res = await runAdapterRequest(adapter, "release", { taskId: claimed.task.id, claim: claimed.claim });
    assert.ok(!res.error, "release must not error: " + JSON.stringify(res.error));
    assert.equal(res.result, null);

    // Second claim should get the task again.
    const claimRes2 = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes2.error);
    const claimed2 = claimRes2.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };
    assert.ok(claimed2 !== null);
    assert.equal(claimed2.task.id, "adapter-task-1");
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter complete settles the task", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const claimRes = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes.error);
    const claimed = claimRes.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };

    const res = await runAdapterRequest(adapter, "complete", { taskId: claimed.task.id, claim: claimed.claim, result: "ok" });
    assert.ok(!res.error, "complete must not error: " + JSON.stringify(res.error));
    assert.equal(res.result, null);

    // Subsequent claim returns nothing.
    const claimRes2 = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes2.error);
    assert.equal(claimRes2.result, null);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter fail settles the task with a reason", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const claimRes = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes.error);
    const claimed = claimRes.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };

    const res = await runAdapterRequest(adapter, "fail", { taskId: claimed.task.id, claim: claimed.claim, reason: "nope" });
    assert.ok(!res.error, "fail must not error: " + JSON.stringify(res.error));
    assert.equal(res.result, null);

    // Subsequent claim returns nothing.
    const claimRes2 = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes2.error);
    assert.equal(claimRes2.result, null);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter reports claim_lost on stale epoch/token", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const claimRes = await runAdapterRequest(adapter, "claimReady", { channel: "work/", lease: 30, wait: 0 });
    assert.ok(!claimRes.error);
    const claimed = claimRes.result as { task: { id: string }; claim: { epoch: number; token: string; until: string } };

    // Complete the task so the claim is over.
    await runAdapterRequest(adapter, "complete", { taskId: claimed.task.id, claim: claimed.claim, result: "ok" });

    // Now try to renew with the old claim -> must get claim_lost.
    const res = await runAdapterRequest(adapter, "renew", { taskId: claimed.task.id, claim: claimed.claim, lease: 30 });
    assert.ok(res.error, "renew after complete must error");
    assert.equal(res.error?.code, "claim_lost");
    assert.equal(res.error?.claimLost, true);
    assert.equal(res.error?.status, 409);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter unknown method returns an error", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  try {
    const res = await runAdapterRequest(adapter, "noSuchMethod", {});
    assert.ok(res.error);
    assert.equal(res.error?.code, "unknown_method");
    assert.equal(res.error?.claimLost, false);
  } finally {
    adapter.kill("SIGTERM");
    fixture.stop();
  }
});

test("adapter exits cleanly on stdin end", async () => {
  const fixture = await startFixture({ ready: true });
  const adapter = spawn(process.execPath, [ADAPTER], {
    env: envWithFixture(fixture.url),
    stdio: ["pipe", "pipe", "inherit"],
  });

  adapter.stdin?.end();
  await new Promise<void>((resolve) => {
    adapter.on("exit", () => resolve());
    setTimeout(() => resolve(), 2000);
  });
  assert.equal(adapter.exitCode, 0);
  fixture.stop();
});
