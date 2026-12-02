---
"coordinate": minor
---

Move the whole CLI surface onto @cutils/cli 0.9.0: the argv parser, the help screens and the did-you-mean block all live in the library now.

`enqueue` and `run` capture the command with the library's remainder args, so a dash-leading command works without `--`. The group verbs (`lease`, `agent`, `cap`, `dead`, `service`) are nested command trees with a help screen per sub-verb, and `daemon` answers `--help` without touching the running daemon. A verb that does not exist exits 1 with a did-you-mean block, so `coordinate statu` points at `status` and `stats`.

The local sectioned help renderer and the argparse-style remainder pre-split are gone, along with roughly 750 lines of hand-rolled argv parsing.
