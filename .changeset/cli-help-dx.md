---
"coordinate": minor
---

Every verb now has a real help screen.

- `coordinate --help` lists the verbs; `coordinate <verb> --help` documents one verb with its usage, arguments, options and examples. A group verb has a screen per sub-verb, so `coordinate lease acquire --help` documents the acquire call. `help <verb>` prints the same screen.
- The screens are plain text when piped (no ANSI escapes), wrap at 90 columns and end with a `LEARN MORE` pointer to the command reference, so agents read them without a terminal.
- `enqueue` and `run` keep the argparse REMAINDER shape: `enqueue ls -la`, `enqueue -- -odd-binary` and `run pytest -x` all capture the command verbatim.
- `--slot` is truly repeatable: `--slot tool:vitest --slot tool:tsc` claims both keys.
- `--help` and `-h` exit 0 on every verb; the CLI with no arguments still prints the root screen and exits 1.
