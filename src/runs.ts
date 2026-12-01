// Run directories: the journal of one attempt, shared by the daemon and the
// keeper. The daemon decides what runs and the keeper holds the processes, so
// a daemon restart or upgrade does not end work in flight.
//
// <state dir>/runs/<job>-<attempt>/
//   spawn.json    what to start (daemon writes, keeper reads)
//   started.json  the pid of the started process (keeper writes)
//   in.ndjson     bytes for the agent's stdin (daemon appends, keeper tails)
//   out.ndjson    bytes from the agent's stdout (keeper appends, daemon tails)
//   exit.json     how the process ended (keeper writes)
//
// Every file is append-only or written once by renaming a temporary file, so a
// reader never sees half of one. The contract is versioned (RUNS_CONTRACT):
// additive changes only inside a version, so an old keeper keeps serving a
// newer daemon.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { dbPath } from "./env.ts";

export const RUNS_CONTRACT = 1;

export interface SpawnSpec {
  v: number;
  mode: string; // "acp" (stdin and stdout journaled) or "cmd" (output goes to log files)
  argv: string[]; // the program and its arguments, used when shell is empty
  shell: string; // a shell command line, "" when argv is used
  cwd: string | null;
  env: Record<string, string>;
  stdoutPath: string | null;
  stderrPath: string | null;
}

export interface StartedInfo {
  v: number;
  pid: number;
  ts: number;
  error: string | null;
}

export interface ExitInfo {
  v: number;
  code: number | null;
  signal: string | null;
  ts: number;
  error: string | null;
}

export interface KeeperInfo {
  v: number;
  pid: number;
  started: number;
  beat: number;
}

export function runsDir(): string {
  return path.join(path.dirname(path.resolve(dbPath())), "runs");
}

export function runDir(jid: number, attempt: number): string {
  return path.join(runsDir(), String(jid) + "-" + String(attempt));
}

export function keeperInfoPath(): string {
  return path.join(runsDir(), "keeper.json");
}

// Write a small JSON file so that readers see all of it or none of it.
export function writeAtomic(p: string, data: unknown): void {
  const tmp = p + "." + String(process.pid) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data) + "\n");
  fs.renameSync(tmp, p);
}

export function readJson<T>(p: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  if (pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// The keeper is up when it has beaten recently and its process exists.
export const KEEPER_STALE_S = 5;

export function keeperAlive(): KeeperInfo | null {
  const info = readJson<KeeperInfo>(keeperInfoPath());
  if (info === null || typeof info.pid !== "number") {
    return null;
  }
  if (Date.now() / 1000 - info.beat > KEEPER_STALE_S || !pidAlive(info.pid)) {
    return null;
  }
  return info;
}

export function writeSpawn(dir: string, spec: SpawnSpec): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "in.ndjson"), "", { flag: "a" });
  fs.writeFileSync(path.join(dir, "out.ndjson"), "", { flag: "a" });
  writeAtomic(path.join(dir, "spawn.json"), spec);
}

export function readStarted(dir: string): StartedInfo | null {
  return readJson<StartedInfo>(path.join(dir, "started.json"));
}

export function readExit(dir: string): ExitInfo | null {
  return readJson<ExitInfo>(path.join(dir, "exit.json"));
}

// Append bytes to a journal file.
export function appendTo(p: string, text: string): void {
  fs.appendFileSync(p, text);
}

// Reads a file that only grows, handing back each new piece once. The offset
// is in bytes, so a reader that starts at zero replays the whole journal.
export class JournalReader {
  path: string;
  offset = 0;

  constructor(p: string) {
    this.path = p;
  }

  read(): string {
    try {
      const size = fs.statSync(this.path).size;
      if (size <= this.offset) {
        return "";
      }
      const fd = fs.openSync(this.path, "r");
      try {
        const buf = Buffer.alloc(size - this.offset);
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        this.offset = this.offset + n;
        return buf.slice(0, n).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return "";
    }
  }
}

// Run directories on disk, newest attempt included.
export function listRunDirs(): string[] {
  const out: string[] = [];
  try {
    for (const name of fs.readdirSync(runsDir())) {
      if (/^\d+-\d+$/.test(name)) {
        out.push(path.join(runsDir(), name));
      }
    }
  } catch {
    // no runs yet
  }
  return out;
}

export function removeRunDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort: retention clears leftovers
  }
}

// Start the keeper unless one is already serving this state dir. The keeper is
// detached and logs next to the run directories. Under a compiled binary it is
// the same binary with the hidden `keeper` verb; under node it is the CLI
// entry point.
export function ensureKeeper(): boolean {
  if (keeperAlive() !== null) {
    return true;
  }
  fs.mkdirSync(runsDir(), { recursive: true });
  const log = fs.openSync(path.join(runsDir(), "keeper.log"), "a");
  const compiled = path.basename(process.execPath).startsWith("coordinate");
  const argv = compiled ? ["keeper"] : [process.argv[1], "keeper"];
  try {
    const child = cp.spawn(process.execPath, argv, {
      detached: true,
      stdio: ["ignore", log, log],
      env: process.env,
    });
    child.on("error", (_e: Error) => {});
    child.unref();
    return child.pid !== undefined && child.pid !== null;
  } finally {
    fs.closeSync(log);
  }
}
