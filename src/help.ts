// API-SWAP: delete this file when @cutils/cli 0.9.0 lands; the library's
// sectioned renderer replaces it (ProgramSpec.help{color,width,sections,
// showGlobalOptions,theme,tty}, examples/learnMore fields, exported
// shouldColor()/suggestCommands()).
//
// Local sectioned plain-text help renderer over the cli-spec.ts data.
// Rules enforced here and asserted in test/help.test.mjs:
// - zero ANSI escapes anywhere (piped output is byte-clean)
// - no line exceeds 90 characters (long descriptions wrap at 90)

import { LEARN_MORE, ROOT_SUMMARY, VERBS, type Verb, type VerbOption } from "./cli-spec.ts";
import { CLI_VERSION } from "./version.ts";

const WIDTH = 90;
const INDENT = "  ";

// Wrap one paragraph into lines no longer than WIDTH, with a hanging indent.
function wrap(text: string, width: number, indent: string): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (cur === "") {
      cur = w;
    } else if (cur.length + 1 + w.length <= width) {
      cur = cur + " " + w;
    } else {
      lines.push(cur);
      cur = indent + w;
    }
  }
  if (cur !== "") {
    lines.push(cur);
  }
  return lines.length === 0 ? [""] : lines;
}

function section(out: string[], title: string): void {
  out.push("");
  out.push(title + ":");
}

function twoColumn(out: string[], rows: [string, string][]): void {
  let w = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][0].length > w) {
      w = rows[i][0].length;
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const desc = rows[i][1];
    if (desc === "") {
      out.push(rows[i][0]);
      continue;
    }
    const label = rows[i][0] + " ".repeat(w - rows[i][0].length);
    // a two-column row keeps the description on the same line when it fits,
    // otherwise the description hangs at the description column
    const col = 2 + w + 2;
    if (desc.length <= WIDTH - col) {
      out.push(INDENT + label + "  " + desc);
    } else {
      const wrapped = wrap(desc, WIDTH - col, " ".repeat(col));
      out.push(INDENT + label + "  " + wrapped[0]);
      for (let j = 1; j < wrapped.length; j++) {
        out.push(wrapped[j]);
      }
    }
  }
}

function optionLabel(o: VerbOption): string {
  return o.metavar === null ? "--" + o.name : "--" + o.name + " " + o.metavar;
}

function argLabel(name: string, optional?: boolean, variadic?: boolean): string {
  let inner = name;
  if (variadic === true) {
    inner = inner + "...";
  }
  return optional === true ? "[" + inner + "]" : "<" + inner + ">";
}

// The usage tail for a verb, relative to "coordinate". The declared usage
// string already carries the full command path ("coordinate lease acquire
// <key>"), so it is used as is.
function usageTail(v: Verb, path: string): string {
  if (v.usage !== undefined) {
    return v.usage.slice("coordinate ".length);
  }
  if (v.subs !== undefined) {
    const names: string[] = [];
    for (let i = 0; i < v.subs.length; i++) {
      names.push(v.subs[i].name);
    }
    return path + " <" + names.join("|") + ">";
  }
  return path;
}

function pushExamples(out: string[], v: Verb): void {
  if (v.examples === undefined) {
    return;
  }
  section(out, "EXAMPLES");
  for (let i = 0; i < v.examples.length; i++) {
    out.push(INDENT + v.examples[i]);
  }
}

// Per-verb screen: verb + summary, USAGE, ARGUMENTS, OPTIONS, SUBCOMMANDS,
// EXAMPLES, LEARN MORE. `path` is the full command path ("enqueue",
// "lease acquire"), so a sub-verb screen reads "coordinate lease acquire".
export function verbHelp(path: string, v: Verb): string {
  const out: string[] = [];
  out.push("coordinate " + path + " - " + v.summary);
  section(out, "USAGE");
  const tail = usageTail(v, path);
  // A long usage line wraps with a hanging indent, so no line is wider
  // than the screen.
  const usageLines = wrap("coordinate " + tail, WIDTH, INDENT + "  ");
  for (let i = 0; i < usageLines.length; i++) {
    out.push(INDENT + usageLines[i]);
  }
  if (v.args !== undefined && v.args.length > 0) {
    section(out, "ARGUMENTS");
    const rows: [string, string][] = [];
    for (let i = 0; i < v.args.length; i++) {
      const a = v.args[i];
      rows.push([argLabel(a.name, a.optional, a.variadic), a.description]);
    }
    twoColumn(out, rows);
  }
  if (v.options !== undefined && v.options.length > 0) {
    section(out, "OPTIONS");
    const rows: [string, string][] = [];
    for (let i = 0; i < v.options.length; i++) {
      const o = v.options[i];
      rows.push([optionLabel(o), o.description]);
    }
    twoColumn(out, rows);
  }
  if (v.subs !== undefined) {
    section(out, "SUBCOMMANDS");
    const rows: [string, string][] = [];
    for (let i = 0; i < v.subs.length; i++) {
      rows.push([v.subs[i].name, v.subs[i].summary]);
    }
    twoColumn(out, rows);
  }
  pushExamples(out, v);
  section(out, "LEARN MORE");
  out.push(INDENT + LEARN_MORE);
  return out.join("\n");
}

// Root screen: name + version + summary, USAGE, COMMANDS, LEARN MORE.
export function rootHelp(): string {
  const out: string[] = [];
  out.push("coordinate " + CLI_VERSION + " - " + ROOT_SUMMARY);
  section(out, "USAGE");
  out.push(INDENT + "coordinate <verb> [args]");
  section(out, "COMMANDS");
  const rows: [string, string][] = [];
  for (let i = 0; i < VERBS.length; i++) {
    const v = VERBS[i];
    if (v.subs !== undefined) {
      const names: string[] = [];
      for (let j = 0; j < v.subs.length; j++) {
        names.push(v.subs[j].name);
      }
      rows.push([v.name, v.summary + " (" + names.join(", ") + ")"]);
    } else {
      rows.push([v.name, v.summary]);
    }
  }
  twoColumn(out, rows);
  section(out, "LEARN MORE");
  out.push(INDENT + LEARN_MORE);
  return out.join("\n");
}

export function printRootHelp(): void {
  process.stdout.write(rootHelp() + "\n");
}

// Print the screen for a verb path ("enqueue" or "lease acquire").
// Returns false when the path names no verb.
export function printVerbHelp(path: string): boolean {
  const parts = path.split(" ");
  let found: Verb | null = null;
  let label = "";
  for (let i = 0; i < VERBS.length; i++) {
    const v = VERBS[i];
    if (v.name === parts[0]) {
      if (parts.length === 1) {
        found = v;
        label = v.name;
        break;
      }
      const subs = v.subs;
      if (subs !== undefined) {
        for (let j = 0; j < subs.length; j++) {
          if (subs[j].name === parts[1]) {
            found = subs[j];
            label = v.name + " " + subs[j].name;
            break;
          }
        }
      }
      break;
    }
  }
  if (found === null) {
    return false;
  }
  process.stdout.write(verbHelp(label, found) + "\n");
  return true;
}
