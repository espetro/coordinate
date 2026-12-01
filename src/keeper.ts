// The keeper: one small, rarely changed process that owns the processes and
// pipes of every running job, so the daemon can restart or upgrade without
// ending work in flight. It decides nothing. It starts what a run directory
// asks for, relays the agent's stdin and stdout through the run's journal files
// and records how each process ended. No database, no config, no scheduler.
// The file layout is the contract, see runs.ts.
//
// It exits on its own when it has been idle for a while, so a new keeper
// (from a newer binary) takes over at the next job without any handoff.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { KeeperInfo, SpawnSpec } from "./runs.ts";
import {
  JournalReader,
  RUNS_CONTRACT,
  keeperAlive,
  keeperInfoPath,
  listRunDirs,
  pidAlive,
  readJson,
  runsDir,
  writeAtomic,
} from "./runs.ts";

const TICK_MS = 50;
const SCAN_EVERY = 5; // ticks between scans for new run directories
const IDLE_EXIT_S = Number(process.env["COORDINATE_KEEPER_IDLE_S"] ?? "120");
const SH = "/bin/sh";

interface Held {
  dir: string;
  proc: cp.ChildProcess;
  acp: boolean;
  input: JournalReader;
  outPath: string;
  exited: boolean;
  exitedAt: number;
}

function lockPath(): string {
  return path.join(runsDir(), "keeper.lock");
}

// One keeper per state dir. The lock file names the pid that holds it, and a
// lock whose pid is gone is taken over.
function takeLock(): boolean {
  fs.mkdirSync(runsDir(), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lockPath(), String(process.pid) + "\n", { flag: "wx" });
      return true;
    } catch {
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(lockPath(), "utf8").trim());
      } catch {
        holder = 0;
      }
      if (holder > 0 && holder !== process.pid && pidAlive(holder)) {
        return false;
      }
      try {
        fs.unlinkSync(lockPath());
      } catch {
        // raced with another keeper start
      }
    }
  }
  return false;
}

function writeExit(dir: string, code: number | null, signal: string | null, error: string | null): void {
  try {
    writeAtomic(path.join(dir, "exit.json"), { v: RUNS_CONTRACT, code: code, signal: signal, ts: Date.now() / 1000, error: error });
  } catch {
    // the daemon removed the run directory first: nobody is waiting for it
  }
}

function writeStarted(dir: string, pid: number, error: string | null): void {
  try {
    writeAtomic(path.join(dir, "started.json"), { v: RUNS_CONTRACT, pid: pid, ts: Date.now() / 1000, error: error });
  } catch {
    // the run directory is gone
  }
}

function startRun(dir: string, spec: SpawnSpec, held: Map<string, Held>): void {
  const acp = spec.mode === "acp";
  const outPath = path.join(dir, "out.ndjson");
  const errFd = spec.stderrPath === null ? -1 : fs.openSync(spec.stderrPath, "a");
  const outFd = spec.stdoutPath === null ? -1 : fs.openSync(spec.stdoutPath, "a");
  let proc: cp.ChildProcess;
  try {
    const cmd = spec.shell !== "" ? [SH, "-c", spec.shell] : spec.argv;
    const cwd = spec.cwd === null ? undefined : spec.cwd;
    // Each stdio form is spelled out: scriptc lowers literal forms only.
    if (acp) {
      proc =
        errFd === -1
          ? cp.spawn(cmd[0], cmd.slice(1), { cwd: cwd, detached: true, env: spec.env, stdio: ["pipe", "pipe", "ignore"] })
          : cp.spawn(cmd[0], cmd.slice(1), { cwd: cwd, detached: true, env: spec.env, stdio: ["pipe", "pipe", errFd] });
    } else {
      const stdio: ("ignore" | "inherit" | number)[] = ["ignore", outFd === -1 ? "ignore" : outFd, errFd === -1 ? "ignore" : errFd];
      const opts = { cwd: cwd, detached: true, env: spec.env, stdio };
      proc = cp.spawn(cmd[0], cmd.slice(1), opts);
    }
  } catch (e) {
    writeStarted(dir, 0, String(e));
    writeExit(dir, null, null, String(e));
    return;
  } finally {
    // The child holds its own copies.
    if (errFd !== -1) {
      fs.closeSync(errFd);
    }
    if (outFd !== -1) {
      fs.closeSync(outFd);
    }
  }
  const h: Held = { dir, proc, acp, input: new JournalReader(path.join(dir, "in.ndjson")), outPath, exited: false, exitedAt: 0 };
  held.set(dir, h);
  proc.on("error", (err: Error) => {
    if (!h.exited) {
      h.exited = true;
      h.exitedAt = Date.now() / 1000;
      writeExit(dir, null, null, err.message);
    }
  });
  if (proc.pid === undefined || proc.pid === null) {
    writeStarted(dir, 0, "spawn failed");
    return;
  }
  writeStarted(dir, proc.pid, null);
  const stdout = proc.stdout;
  if (acp && stdout !== null && stdout !== undefined) {
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      try {
        fs.appendFileSync(outPath, chunk);
      } catch {
        // the run directory was removed: nothing left to record
      }
    });
    stdout.on("error", () => {});
  }
  const stdin = proc.stdin;
  if (stdin !== null && stdin !== undefined) {
    stdin.on("error", () => {});
  }
  const finish = (code: number | null, signal: string | null): void => {
    if (h.exited) {
      return;
    }
    h.exited = true;
    h.exitedAt = Date.now() / 1000;
    writeExit(dir, code, signal, null);
  };
  // 'close' fires after the stdio streams end, so every byte of output is in
  // the journal before the exit record appears. A grandchild that keeps the
  // pipe open delays it, so 'exit' arms a fallback.
  proc.on("close", (code: number | null, signal: string | null) => finish(code, signal));
  proc.on("exit", (code: number | null, signal: string | null) => {
    const t = setTimeout(() => finish(code, signal), 2000);
    t.unref();
  });
}

function pump(h: Held): void {
  if (!h.acp || h.exited) {
    return;
  }
  const text = h.input.read();
  if (text === "") {
    return;
  }
  const stdin = h.proc.stdin;
  if (stdin !== null && stdin !== undefined && !stdin.destroyed) {
    stdin.write(text);
  }
}

export async function runKeeper(): Promise<void> {
  if (!takeLock()) {
    process.stderr.write("coordinate keeper: already running\n");
    process.exit(0);
  }
  const alive = keeperAlive();
  if (alive !== null && alive.pid !== process.pid) {
    process.stderr.write("coordinate keeper: pid " + String(alive.pid) + " is serving this state dir\n");
    process.exit(0);
  }
  const started = Date.now() / 1000;
  const held = new Map<string, Held>();
  let tick = 0;
  let lastBusy = Date.now() / 1000;
  const beat = (): void => {
    const info: KeeperInfo = { v: RUNS_CONTRACT, pid: process.pid, started: started, beat: Date.now() / 1000 };
    writeAtomic(keeperInfoPath(), info);
  };
  const leave = (): void => {
    // Children keep running without us only if nobody asked for them: an
    // explicit keeper stop leaves them in their groups and ends their pipes.
    try {
      fs.unlinkSync(keeperInfoPath());
    } catch {
      // already gone
    }
    try {
      fs.unlinkSync(lockPath());
    } catch {
      // already gone
    }
    process.exit(0);
  };
  process.on("SIGTERM", leave);
  process.on("SIGINT", leave);
  process.on("SIGHUP", () => {});
  beat();
  setInterval(() => {
    tick = tick + 1;
    const now = Date.now() / 1000;
    if (tick % SCAN_EVERY === 0) {
      for (const dir of listRunDirs()) {
        if (held.has(dir) || fs.existsSync(path.join(dir, "started.json"))) {
          continue;
        }
        const spec = readJson<SpawnSpec>(path.join(dir, "spawn.json"));
        if (spec !== null) {
          startRun(dir, spec, held);
        }
      }
    }
    let live = 0;
    for (const h of held.values()) {
      pump(h);
      if (h.exited) {
        // keep serving the journal until the daemon has read the exit record
        // and removed the run directory
        if (!fs.existsSync(h.dir) || now - h.exitedAt > 60) {
          held.delete(h.dir);
        }
      } else {
        live = live + 1;
      }
    }
    if (tick % 20 === 0) {
      beat();
    }
    if (live > 0 || held.size > 0) {
      lastBusy = now;
    }
    if (now - lastBusy > IDLE_EXIT_S) {
      // Remove the beat first, then look once more for a request that raced in.
      try {
        fs.unlinkSync(keeperInfoPath());
      } catch {
        // already gone
      }
      for (const dir of listRunDirs()) {
        if (!fs.existsSync(path.join(dir, "started.json")) && fs.existsSync(path.join(dir, "spawn.json"))) {
          beat();
          lastBusy = now;
          return;
        }
      }
      leave();
    }
  }, TICK_MS);
}
