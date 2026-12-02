// The argparse REMAINDER shape of `enqueue` and `run`: the flags come first,
// then the command, and everything from the first non-option token (or from
// an explicit `--`) belongs to the command.
//
// @cutils/cli 0.8.1 has no remainder arg spec, so the split happens here
// before the library sees the argv: the library only ever sees the flags,
// and the command tokens are handed to the handler verbatim. The 0.9.0 swap
// replaces this with the library's `ArgSpec.remainder` and deletes the file
// (see the API-SWAP markers in src/main.ts).

// The flags a verb accepts before the command starts. A token that is not in
// the list ends the flag section: it is the start of the command, so a
// dash-leading token there is a command, not a mistyped option.
export interface FlagSpec {
  // long flag names without the leading dashes
  names: string[];
  // the flags that take a value (the value is the next token)
  valued: string[];
  // flags that end the flag section (the tokens after them are the command)
  stopAfter?: string[];
  // When true a single-dash token starts the command (a tool's own flag,
  // e.g. `run pytest -x`). When false it is a mistyped option, because the
  // verb's own flags are all long-form.
  singleDashIsCommand?: boolean;
}

// Split argv into the flag section and the command tokens.
export interface RemainderSplit {
  ok: boolean;
  // the flag tokens, minus the command part
  flags: string[];
  // the command tokens, verbatim
  cmd: string[];
  // the token that made the split invalid (a dash-leading unknown flag)
  badOption: string;
}

// Split argv at the first `--` or at the first token that is not a flag.
export function splitRemainder(argv: string[], spec: FlagSpec): RemainderSplit {
  const flags: string[] = [];
  const cmd: string[] = [];
  const dashed = argv.indexOf("--");
  if (dashed >= 0) {
    for (let i = 0; i < dashed; i++) {
      flags.push(argv[i]);
    }
    for (let i = dashed + 1; i < argv.length; i++) {
      cmd.push(argv[i]);
    }
    return { ok: true, flags, cmd, badOption: "" };
  }
  let i = 0;
  while (i < argv.length) {
    const t = argv[i];
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    if (spec.names.indexOf(name) === -1) {
      // Not a flag of this verb: the command starts here. A dash-leading
      // token is a mistyped option, unless the verb accepts single-dash
      // command flags.
      if (name.startsWith("--")) {
        return { ok: false, flags: [], cmd: [], badOption: t };
      }
      if (name.startsWith("-") && spec.singleDashIsCommand !== true) {
        return { ok: false, flags: [], cmd: [], badOption: t };
      }
      break;
    }
    flags.push(t);
    // A valued flag takes the next token as its value.
    if (eq === -1 && spec.valued.indexOf(name) >= 0) {
      i = i + 1;
      if (i >= argv.length) {
        // The value is missing: hand the flag over alone and let the
        // library report the missing value.
        break;
      }
      flags.push(argv[i]);
    }
    i = i + 1;
    // A stop-after flag ends the flag section: the tokens after it are the
    // command (`run --shell 'cmd'` keeps 'cmd' as the shell value and ends
    // the flag section).
    if (eq === -1 && spec.stopAfter !== undefined && spec.stopAfter.indexOf(name) >= 0) {
      break;
    }
  }
  for (let j = i; j < argv.length; j++) {
    cmd.push(argv[j]);
  }
  return { ok: true, flags, cmd, badOption: "" };
}
