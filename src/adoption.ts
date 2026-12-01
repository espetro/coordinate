// How much of the workflow is wired up on this device: the daemon service, the
// agents `enqueue --acp` can start, the guard hook that keeps agent sessions
// inside the queue, and the seat wrapper for hosts that start sessions
// themselves. `coordinate setup` and `coordinate doctor` both read this.
//
// Other tools' settings are only read here. Changing them is left to the
// installer scripts, which `coordinate setup` runs when asked to.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listAgents } from "./agents.ts";
import { retentionTtlS } from "./config.ts";
import { env } from "./env.ts";
import { readStatus, unitPath } from "./service.ts";
import { which } from "./toolclass.ts";

export interface Component {
  name: string;
  ok: boolean; // false only when something is broken
  ready: boolean;
  detail: string;
  fix: string | null;
}

export interface SetupOptions {
  service: boolean;
  guard: boolean;
  seats: boolean;
  guardMode: string | null;
  dryRun: boolean;
}

function component(name: string, ready: boolean, detail: string, fix: string | null): Component {
  return { name: name, ok: true, ready: ready, detail: detail, fix: fix };
}

function broken(name: string, e: unknown): Component {
  return { name: name, ok: false, ready: false, detail: e instanceof Error ? e.message : String(e), fix: null };
}

function home(): string {
  return process.env["HOME"] || os.homedir();
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function serviceComponent(): Component {
  if (process.platform === "win32") {
    return component("service", false, "not supported on Windows; run `coordinate daemon` from a scheduled task", null);
  }
  const s = readStatus();
  if (!s.installed) {
    return component("service", false, "not installed, so the daemon does not start on login", "coordinate setup --service");
  }
  if (s.running === false) {
    return component("service", false, "installed at " + unitPath() + " but not running", "coordinate service install --force");
  }
  return component("service", true, "installed at " + unitPath(), null);
}

function agentsComponent(): Component {
  try {
    const found: string[] = [];
    for (const a of listAgents(null)) {
      if (a.path !== null) {
        found.push(a.name);
      }
    }
    if (found.length === 0) {
      return component("agents", false, "no agent command found on PATH", "coordinate acp list");
    }
    return component("agents", true, "available for `enqueue --acp`: " + found.join(", "), null);
  } catch (e) {
    return broken("agents", e);
  }
}

export function guardConfigs(): { name: string; path: string }[] {
  const xdg = process.env["XDG_CONFIG_HOME"] || path.join(home(), ".config");
  return [
    { name: "claude", path: env("CLAUDE_SETTINGS") || path.join(home(), ".claude", "settings.json") },
    { name: "devin", path: env("DEVIN_CONFIG") || path.join(xdg, "devin", "config.json") },
  ];
}

// A hook command that names the guard, found without assuming the shape of the
// rest of another tool's settings file.
const GUARD_COMMAND = /"command"\s*:\s*"(?:[^"\\]|\\.)*coordinate-guard/;
const GUARD_WARN = /"command"\s*:\s*"COORDINATE_GUARD=warn (?:[^"\\]|\\.)*coordinate-guard/;

function guardComponent(): Component {
  const parts: string[] = [];
  let present = 0;
  let guarded = 0;
  for (const c of guardConfigs()) {
    const text = readText(c.path);
    if (text === null) {
      continue;
    }
    present = present + 1;
    if (GUARD_COMMAND.test(text)) {
      guarded = guarded + 1;
      parts.push(c.name + (GUARD_WARN.test(text) ? " warns" : " blocks"));
    } else {
      parts.push(c.name + " unguarded");
    }
  }
  if (present === 0) {
    return component("guard", false, "no Claude Code or Devin config found to hook", null);
  }
  const ready = guarded === present;
  return component(
    "guard",
    ready,
    "agent sessions spawning agents outside the queue: " + parts.join(", "),
    ready ? null : "coordinate setup --guard",
  );
}

export function t3SettingsPath(): string {
  return env("T3_SETTINGS") || path.join(home(), ".t3", "userdata", "settings.json");
}

function seatsComponent(): Component {
  const text = readText(t3SettingsPath());
  if (text === null) {
    return component("seats", false, "no T3 settings found (only needed for hosts that start sessions themselves)", null);
  }
  const wrapped = text.split("t3-shims/").length - 1;
  if (wrapped === 0) {
    return component("seats", false, "T3 sessions start without a seat, so they do not count against the cap", "coordinate setup --seats");
  }
  return component("seats", true, String(wrapped) + " T3 provider(s) take a seat for each session", null);
}

function retentionComponent(): Component {
  try {
    const ttl = retentionTtlS();
    if (ttl <= 0) {
      return component("retention", true, "off: finished jobs, events and logs are kept", null);
    }
    return component("retention", true, "finished jobs, events and logs are deleted after " + String(Math.round((ttl / 86400) * 10) / 10) + " days", null);
  } catch (e) {
    return broken("retention", e);
  }
}

export function inspect(): Component[] {
  return [serviceComponent(), agentsComponent(), guardComponent(), seatsComponent(), retentionComponent()];
}

// The first agent that can be started right now, for the example command.
export function exampleCommand(): string {
  try {
    for (const a of listAgents(null)) {
      if (a.path !== null) {
        return "coordinate enqueue --acp " + a.name + " --cwd . --prompt \"describe this repository\" --follow";
      }
    }
  } catch {
    // reported by the agents component
  }
  return "coordinate enqueue --cwd . --follow -- echo hello";
}

// Helper scripts are installed next to the binary by install.sh.
export function findScript(name: string): string | null {
  const dir = env("SCRIPTS_DIR");
  const candidates: string[] = [];
  if (dir !== null && dir !== "") {
    candidates.push(path.join(dir, name));
  }
  candidates.push(path.join(path.dirname(process.execPath), name));
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return which(name);
}

// Run one installer script, passing its report through. False when it failed.
export function runInstaller(name: string, args: string[], write: (text: string) => void): boolean {
  const script = findScript(name);
  if (script === null) {
    write(name + " not found next to the binary or on PATH; re-run install.sh without --no-scripts\n");
    return false;
  }
  const r = spawnSync(script, args, { encoding: "utf8" });
  if (r.stdout !== undefined) {
    write(r.stdout);
  }
  if (r.stderr !== undefined) {
    write(r.stderr);
  }
  if (r.status !== 0) {
    write(name + " failed" + (r.status === null ? " to start" : " with exit code " + String(r.status)) + "\n");
    return false;
  }
  return true;
}
