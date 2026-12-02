// Tests for the main-ancestry gate in scripts/release-tag.mjs. Each test
// builds a throwaway git repo (plus, where needed, a local bare "origin") so
// the script runs end to end — including the tag creation and its push —
// without touching the real repository or the network.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "release-tag.mjs");
const VERSION = "0.0.0-test";

function git(dir, ...args) {
  const p = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (p.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${p.stderr}`);
  }
  return p.stdout.trim();
}

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-release-tag-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: VERSION }));
  git(dir, "init", "--initial-branch", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Release Test");
  fs.writeFileSync(path.join(dir, "README.md"), "test repo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "init");
  return dir;
}

function run(dir) {
  const p = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8", timeout: 30000 });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

test("refuses when HEAD is not an ancestor of origin/main", () => {
  const dir = rig();
  // Commit on a side branch; no origin at all, so the ancestry check cannot
  // pass even in principle.
  git(dir, "checkout", "-b", "feature");
  fs.writeFileSync(path.join(dir, "feature.txt"), "x\n");
  git(dir, "add", "feature.txt");
  git(dir, "commit", "-m", "feature work");

  const out = run(dir);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /main/);
});

test("refuses when HEAD is a side branch not contained in origin/main", () => {
  const dir = rig();
  // Local bare origin so the fetch succeeds and the ancestry check is what
  // rejects the release.
  git(dir, "clone", "--bare", dir, dir + "-origin.git");
  git(dir, "remote", "add", "origin", dir + "-origin.git");
  git(dir, "push", "origin", "main");
  git(dir, "checkout", "-b", "feature");
  fs.writeFileSync(path.join(dir, "feature.txt"), "x\n");
  git(dir, "add", "feature.txt");
  git(dir, "commit", "-m", "feature work");

  const out = run(dir);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /main/);
  assert.match(out.stderr, /merge the branch first/i);
  assert.equal(git(dir, "tag", "-l", "v" + VERSION), "");
});

test("reports a clear error and exits 1 when origin cannot be fetched", () => {
  const dir = rig();
  // No origin configured at all: the gate needs network access to origin.
  const out = run(dir);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /fetch origin\/main/);
  assert.match(out.stderr, /network access to origin/);
});

test("tags and pushes when HEAD is on main of the local origin", () => {
  const dir = rig();
  // Bare clone acts as origin so fetch and push both work offline.
  git(dir, "clone", "--bare", dir, dir + "-origin.git");
  git(dir, "remote", "add", "origin", dir + "-origin.git");
  git(dir, "push", "origin", "main");

  const out = run(dir);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`v${VERSION}`));
  // The tag was really created and pushed to origin.
  assert.equal(git(dir, "tag", "-l", "v" + VERSION), "v" + VERSION);
  assert.equal(git(dir + "-origin.git", "tag", "-l", "v" + VERSION), "v" + VERSION);
});

test("exits 0 without fetching when the tag already exists", () => {
  const dir = rig();
  git(dir, "tag", "-a", "v" + VERSION, "-m", "release v" + VERSION);

  const out = run(dir);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /already exists/);
});
