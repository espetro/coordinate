// The ACP agent registry: which command speaks the Agent Client Protocol for a
// given agent name. Built-in entries cover the common coding agents, so
// `enqueue --acp <name>` works with no setup. A user file overrides or extends
// them, and --registry replaces both with exactly the file it names.

import * as fs from "node:fs";
import * as path from "node:path";
import { configPath, env } from "./env.ts";
import { which } from "./toolclass.ts";

export interface AgentSpec {
  command: string;
  args: string[];
}

export interface AgentInfo {
  name: string;
  command: string;
  args: string[];
  source: string;
  path: string | null;
  install: string;
}

interface Builtin {
  name: string;
  command: string;
  args: string[];
  install: string;
}

// Claude Code and Codex speak ACP through separate adapter packages. The others
// ship an `acp` subcommand.
const BUILTINS: Builtin[] = [
  { name: "claude", command: "claude-agent-acp", args: [], install: "install the @agentclientprotocol/claude-agent-acp package" },
  { name: "codex", command: "codex-acp", args: [], install: "install the @agentclientprotocol/codex-acp package" },
  { name: "cursor", command: "cursor-agent", args: ["acp"], install: "install the Cursor CLI" },
  { name: "devin", command: "devin", args: ["acp"], install: "install the Devin CLI" },
  { name: "kimi", command: "kimi", args: ["acp"], install: "install the Kimi CLI" },
  { name: "maki", command: "maki", args: ["acp"], install: "install maki" },
  { name: "opencode", command: "opencode", args: ["acp"], install: "install opencode" },
];

export function userRegistryPath(): string {
  return path.join(path.dirname(configPath()), "agents.json");
}

function readRegistryFile(file: string): Record<string, AgentSpec> {
  let raw: Record<string, { command?: string; args?: string[] }>;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { command?: string; args?: string[] }>;
  } catch (e) {
    throw new Error("cannot read agent registry " + file + ": " + (e instanceof Error ? e.message : String(e)));
  }
  const out: Record<string, AgentSpec> = {};
  for (const name of Object.keys(raw)) {
    const spec = raw[name];
    const command = spec.command;
    if (command === undefined || command === null || command === "") {
      throw new Error("agent registry " + file + ": " + name + " needs a \"command\" string");
    }
    out[name] = { command: command, args: spec.args === undefined ? [] : spec.args };
  }
  return out;
}

// With a path: exactly that file. Without: the built-ins, overlaid with the
// user's agents.json when it exists.
export function loadRegistry(p: string | null): Record<string, AgentSpec> {
  if (p !== null && p !== "") {
    return readRegistryFile(path.resolve(p));
  }
  const out: Record<string, AgentSpec> = {};
  for (const b of BUILTINS) {
    out[b.name] = { command: b.command, args: b.args };
  }
  const user = userRegistryPath();
  if (fs.existsSync(user)) {
    const extra = readRegistryFile(user);
    for (const name of Object.keys(extra)) {
      out[name] = extra[name];
    }
  }
  return out;
}

// Resolve the agent command. COORDINATE_ACP_CMD ("node /path/to/agent.js",
// split on spaces, no shell quoting) replaces the command for any agent name.
export function agentCommand(spec: AgentSpec): string[] {
  const override = env("ACP_CMD");
  if (override !== null && override !== "") {
    return override.split(" ").filter((t) => t !== "");
  }
  const out: string[] = [spec.command];
  for (const a of spec.args) {
    out.push(a);
  }
  return out;
}

export function installHint(name: string, command: string): string {
  for (const b of BUILTINS) {
    if (b.name === name && b.command === command) {
      return b.install;
    }
  }
  return "";
}

// The argv to spawn for an agent name. Throws with the known names when the
// name is unknown.
export function resolveAgentCommand(name: string, registry: string | null): string[] {
  const override = env("ACP_CMD");
  if (override !== null && override !== "") {
    return agentCommand({ command: "", args: [] });
  }
  const known = loadRegistry(registry);
  const spec = known[name];
  if (spec === undefined) {
    throw new Error(
      "unknown acp agent: " + name + " (known: " + Object.keys(known).sort().join(", ") + "; add others to " +
        (registry === null || registry === "" ? userRegistryPath() : path.resolve(registry)) + ")",
    );
  }
  return agentCommand(spec);
}

// A message when the command cannot be found on this process's PATH, else null.
// Relative paths resolve against the job's directory at spawn time, so they are
// not checked here.
export function missingCommand(name: string, command: string): string | null {
  if (command.includes("/") && !path.isAbsolute(command)) {
    return null;
  }
  if (which(command) !== null) {
    return null;
  }
  const hint = installHint(name, command);
  return command + " not found on PATH" + (hint === "" ? "" : " (" + hint + ")");
}

export function listAgents(registry: string | null): AgentInfo[] {
  const known = loadRegistry(registry);
  const base = loadBuiltinNames();
  const user = registry === null || registry === "" ? userRegistryPath() : path.resolve(registry);
  const fromFile: Record<string, AgentSpec> = fs.existsSync(user) ? readRegistryFile(user) : {};
  const out: AgentInfo[] = [];
  for (const name of Object.keys(known).sort()) {
    const spec = known[name];
    const source = fromFile[name] !== undefined ? "file" : base.indexOf(name) !== -1 ? "builtin" : "file";
    out.push({
      name: name,
      command: spec.command,
      args: spec.args,
      source: source,
      path: which(spec.command),
      install: installHint(name, spec.command),
    });
  }
  return out;
}

function loadBuiltinNames(): string[] {
  const out: string[] = [];
  for (const b of BUILTINS) {
    out.push(b.name);
  }
  return out;
}
