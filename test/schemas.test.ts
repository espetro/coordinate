// The database boundary: payload decoding and the schema that guards it.
//
// A stored payload column crosses from SQLite into typed code as a string.
// `parsePayload` is where that boundary is checked, so the tests here pin the
// three outcomes: a clean row, a row that is not JSON at all, and a row that
// parses but drifted from the schema.

import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodePayload, parsePayload } from "../src/readmodel.ts";
import { loadRegistry } from "../src/acp.ts";
import {
  AgentSpecSchema,
  ProviderTaskSchema,
  WireResponseSchema,
} from "../src/schemas.ts";
import * as v from "@chttp/val";

test("a well-formed payload decodes with no issues", () => {
  const raw = JSON.stringify({
    cmd: ["echo", "hi"],
    cwd: "/tmp/x",
    agent: null,
    prompt: "hello",
  });
  const r = parsePayload(raw);
  assert.equal(r.issues, null, "a matching payload reports no drift: " + JSON.stringify(r.issues));
  assert.equal(r.value["cmd"] instanceof Array, true);
  assert.equal(r.value["prompt"], "hello");
});

test("a payload with a string cmd is accepted", () => {
  const r = parsePayload(JSON.stringify({ cmd: "echo hi" }));
  assert.equal(r.issues, null);
  assert.equal(r.value["cmd"], "echo hi");
});

test("a payload missing cmd reports the drift but still returns the row", () => {
  const r = parsePayload(JSON.stringify({ cwd: "/tmp/x" }));
  assert.notEqual(r.issues, null, "a payload without cmd must report drift");
  assert.equal(r.issues !== null && r.issues.length > 0, true);
  assert.equal(r.value["cwd"], "/tmp/x", "the row is still returned, not hidden");
});

test("a payload whose cmd has the wrong type reports the drift", () => {
  const r = parsePayload(JSON.stringify({ cmd: 42 }));
  assert.notEqual(r.issues, null);
  assert.equal(r.value["cmd"], 42);
});

test("a payload that is not JSON surfaces as _raw with an issue", () => {
  const r = parsePayload("not json at all");
  assert.notEqual(r.issues, null);
  assert.equal(r.value["_raw"], "not json at all");
});

test("a payload that is a JSON array surfaces as _raw", () => {
  const r = parsePayload("[1,2,3]");
  assert.notEqual(r.issues, null);
  assert.equal(r.value["_raw"], "[1,2,3]");
});

test("decodePayload keeps the historical shape: the decoded object", () => {
  const decoded = decodePayload(JSON.stringify({ cmd: ["true"] }));
  assert.deepEqual(decoded, { cmd: ["true"] });
});

test("decodePayload on a bad row keeps the _raw fallback", () => {
  const decoded = decodePayload("{broken");
  assert.deepEqual(decoded, { _raw: "{broken" });
});

test("a registry entry without a command is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-reg-"));
  const file = path.join(dir, "agents.json");
  fs.writeFileSync(file, JSON.stringify({ broken: { args: ["a"] } }));
  assert.throws(() => loadRegistry(file), /failed schema/);
});

test("a registry entry with a non-string command is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-reg-"));
  const file = path.join(dir, "agents.json");
  fs.writeFileSync(file, JSON.stringify({ broken: { command: 7 } }));
  assert.throws(() => loadRegistry(file), /failed schema/);
});

test("a registry entry with non-string args is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-reg-"));
  const file = path.join(dir, "agents.json");
  fs.writeFileSync(file, JSON.stringify({ broken: { command: "node", args: [1, 2] } }));
  assert.throws(() => loadRegistry(file), /failed schema/);
});

test("a valid registry entry loads with its args", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-reg-"));
  const file = path.join(dir, "agents.json");
  fs.writeFileSync(file, JSON.stringify({ ok: { command: "node", args: ["a.ts"] } }));
  const specs = loadRegistry(file);
  assert.deepEqual(specs["ok"], { command: "node", args: ["a.ts"] });
});

test("a registry entry without args loads with an empty arg list", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-reg-"));
  const file = path.join(dir, "agents.json");
  fs.writeFileSync(file, JSON.stringify({ ok: { command: "node" } }));
  const specs = loadRegistry(file);
  assert.deepEqual(specs["ok"], { command: "node", args: [] });
});

test("a wire response with an extra adapter field is still accepted", () => {
  const r = v.safeParse(WireResponseSchema, {
    v: 1,
    id: 7,
    result: { ok: true },
    adapterNote: "hello",
  });
  assert.equal(r.success, true, "adapter extensions must not break the wire");
});

test("a wire response with the wrong version is rejected", () => {
  const r = v.safeParse(WireResponseSchema, { v: 2, id: 7 });
  assert.equal(r.success, false);
});

test("a wire error keeps its optional status", () => {
  const r = v.safeParse(WireResponseSchema, {
    v: 1,
    id: 7,
    error: { code: "claim_lost", message: "gone", claimLost: true, status: 409 },
  });
  assert.equal(r.success, true);
  const resp = r.output as { error?: { status?: number } };
  assert.equal(resp.error?.status, 409);
});

test("a provider task with a null owner is accepted", () => {
  const r = v.safeParse(ProviderTaskSchema, {
    id: "t1",
    state: "ready",
    epoch: 3,
    owner: null,
    needs: [],
    claimUntil: null,
    result: null,
    reason: null,
    labels: {},
    text: "do the thing",
  });
  assert.equal(r.success, true);
});

test("a provider task with a missing id is rejected", () => {
  const r = v.safeParse(ProviderTaskSchema, { state: "ready" });
  assert.equal(r.success, false);
});

test("an agent spec with args of the wrong type is rejected", () => {
  const r = v.safeParse(AgentSpecSchema, { command: "node", args: "a.ts" });
  assert.equal(r.success, false);
});
