// Provider transport tests: the newline-delimited JSON protocol between
// coordinate's core and an adapter process.
//
// The adapter here is a small script written to a temp dir, so the test
// exercises the real transport (a spawned child, pipes, framed lines,
// matched answers) without needing a vendor or a network.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderClient, ProviderError, parseClaim, parseTask, resolveProvider } from "../src/provider.ts";

// A fake adapter: reads a line, answers it. It records what it was asked, so
// the test can prove the core sent what it meant to send.
function writeAdapter(dir: string, body: string): string {
  const file = path.join(dir, "adapter.mjs");
  fs.writeFileSync(file, body, "utf8");
  return file;
}

const ECHO_ADAPTER = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: { method: req.method, params: req.params } }) + "\\n");
  }
});
`;

// An adapter that always fails with a lost claim: the fence signal.
const LOST_ADAPTER = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ v: 1, id: req.id, error: { code: "claim_lost", message: "this claim is over", claimLost: true, status: 409 } }) + "\\n");
  }
});
`;

// An adapter that never answers: the core's timeout must bound the call.
const SILENT_ADAPTER = `
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {});
`;

function spec(file: string, env: Record<string, string> = {}) {
  return { id: "fake", command: [process.execPath, file], env, config: {} };
}

test("the transport sends a request and matches the answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(dir, ECHO_ADAPTER);
  const client = new ProviderClient(spec(file));
  try {
    const raw = (await client.call("list", { channel: "work/", limit: 5 })) as { method: string; params: Record<string, unknown> };
    assert.equal(raw.method, "list");
    assert.equal(raw.params["channel"], "work/");
    assert.equal(raw.params["limit"], 5);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("several calls in flight are matched by id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(dir, ECHO_ADAPTER);
  const client = new ProviderClient(spec(file));
  try {
    const calls = [client.call("list", { channel: "a" }), client.call("claimReady", { channel: "b" }), client.call("renew", { channel: "c" })];
    const answers = (await Promise.all(calls)) as { method: string }[];
    const methods = answers.map((a) => a.method).sort();
    assert.deepEqual(methods, ["claimReady", "list", "renew"]);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lost claim comes back as a claimLost error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(dir, LOST_ADAPTER);
  const client = new ProviderClient(spec(file));
  try {
    await assert.rejects(
      () => client.call("complete", { taskId: "1", claim: { epoch: 1, token: "t", until: "" } }),
      (e: unknown) => {
        assert.ok(e instanceof ProviderError);
        assert.equal(e.claimLost, true);
        assert.equal(e.code, "claim_lost");
        assert.equal(e.status, 409);
        return true;
      },
    );
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a provider that never answers fails the call instead of hanging", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(dir, SILENT_ADAPTER);
  // A short bound, so the test does not wait out the production timeout.
  const client = new ProviderClient(spec(file), 500);
  try {
    await assert.rejects(
      () => client.call("list", { channel: "work/" }),
      (e: unknown) => {
        assert.ok(e instanceof ProviderError);
        assert.equal(e.code, "timeout");
        return true;
      },
    );
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claimReady reads the task and the claim", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(
    dir,
    `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({
      v: 1,
      id: req.id,
      result: {
        task: { id: "t1", state: "ready", epoch: 3, owner: null, needs: ["t0"], claimUntil: null, result: null, reason: null, labels: { type: "agent" }, text: "do the thing" },
        claim: { epoch: 3, token: "tok", until: "2026-12-31T18:00:00.000Z" },
      },
    }) + "\\n");
  }
});
`,
  );
  const client = new ProviderClient(spec(file));
  try {
    const claimed = await client.claimReady("work/", { type: "agent" }, 900, 0);
    assert.notEqual(claimed, null);
    assert.equal(claimed!.task.id, "t1");
    assert.equal(claimed!.task.text, "do the thing");
    assert.equal(claimed!.task.labels["type"], "agent");
    assert.deepEqual(claimed!.task.needs, ["t0"]);
    assert.equal(claimed!.claim.epoch, 3);
    assert.equal(claimed!.claim.token, "tok");
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claimReady on an empty provider is null, not an error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-provider-"));
  const file = writeAdapter(
    dir,
    `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ v: 1, id: req.id, result: null }) + "\\n");
  }
});
`,
  );
  const client = new ProviderClient(spec(file));
  try {
    const claimed = await client.claimReady("work/", {}, 900, 0);
    assert.equal(claimed, null);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- parseTask / parseClaim ---
test("parseTask reads the flat task shape", () => {
  const task = parseTask({ id: "x", state: "claimed", epoch: 2, owner: "me", needs: ["a"], claimUntil: "then", result: null, reason: null, labels: { k: "v" }, text: "hi" });
  assert.notEqual(task, null);
  assert.equal(task!.id, "x");
  assert.equal(task!.epoch, 2);
  assert.equal(task!.labels["k"], "v");
});

test("parseTask rejects a value that is not a task", () => {
  assert.equal(parseTask(null), null);
  assert.equal(parseTask("nope"), null);
  assert.equal(parseTask({ no: "id" }), null);
});

test("parseClaim reads the epoch, token and until", () => {
  const claim = parseClaim({ epoch: 1, token: "t", until: "u" });
  assert.notEqual(claim, null);
  assert.equal(claim!.epoch, 1);
  assert.equal(parseClaim({ epoch: 1 }), null);
});

// --- resolveProvider ---
test("resolveProvider returns nothing when no provider is named", () => {
  const saved = process.env["COORDINATE_PROVIDER"];
  delete process.env["COORDINATE_PROVIDER"];
  try {
    const resolved = resolveProvider();
    assert.equal(resolved.spec, null);
    assert.equal(resolved.reason, null);
  } finally {
    if (saved !== undefined) {
      process.env["COORDINATE_PROVIDER"] = saved;
    }
  }
});

test("resolveProvider reads the provider id, command and config", () => {
  const saved = {
    id: process.env["COORDINATE_PROVIDER"],
    cmd: process.env["COORDINATE_PROVIDER_COMMAND"],
    cfg: process.env["COORDINATE_PROVIDER_CONFIG"],
  };
  process.env["COORDINATE_PROVIDER"] = "vercel-board";
  process.env["COORDINATE_PROVIDER_COMMAND"] = JSON.stringify(["node", "/tmp/adapter.mjs"]);
  process.env["COORDINATE_PROVIDER_CONFIG"] = JSON.stringify({ channel: "ops/" });
  try {
    const resolved = resolveProvider();
    assert.notEqual(resolved.spec, null);
    assert.equal(resolved.spec!.id, "vercel-board");
    assert.deepEqual(resolved.spec!.command, ["node", "/tmp/adapter.mjs"]);
    assert.equal(resolved.spec!.config["channel"], "ops/");
  } finally {
    for (const [k, v] of [["COORDINATE_PROVIDER", saved.id], ["COORDINATE_PROVIDER_COMMAND", saved.cmd], ["COORDINATE_PROVIDER_CONFIG", saved.cfg]] as [string, string | undefined][]) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
});

test("resolveProvider falls back to the conventional adapter binary name", () => {
  const saved = {
    id: process.env["COORDINATE_PROVIDER"],
    cmd: process.env["COORDINATE_PROVIDER_COMMAND"],
  };
  process.env["COORDINATE_PROVIDER"] = "acme-issues";
  delete process.env["COORDINATE_PROVIDER_COMMAND"];
  try {
    const resolved = resolveProvider();
    assert.notEqual(resolved.spec, null);
    assert.deepEqual(resolved.spec!.command, ["coordinate-provider-acme-issues"]);
  } finally {
    if (saved.id === undefined) {
      delete process.env["COORDINATE_PROVIDER"];
    } else {
      process.env["COORDINATE_PROVIDER"] = saved.id;
    }
    if (saved.cmd !== undefined) {
      process.env["COORDINATE_PROVIDER_COMMAND"] = saved.cmd;
    }
  }
});

test("resolveProvider says why a provider is not usable", () => {
  const saved = process.env["COORDINATE_PROVIDER_COMMAND"];
  process.env["COORDINATE_PROVIDER"] = "vercel-board";
  process.env["COORDINATE_PROVIDER_COMMAND"] = "not json";
  try {
    const resolved = resolveProvider();
    assert.equal(resolved.spec, null);
    assert.notEqual(resolved.reason, null);
  } finally {
    if (saved === undefined) {
      delete process.env["COORDINATE_PROVIDER_COMMAND"];
    } else {
      process.env["COORDINATE_PROVIDER_COMMAND"] = saved;
    }
    delete process.env["COORDINATE_PROVIDER"];
  }
});
