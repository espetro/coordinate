---
"coordinate": patch
---

Fix `coordinate tui` exiting after its first frame: the dispatch handler resolved before the app exited, so `main()` killed the process immediately. The TUI now stays alive until quit and propagates the app's exit code. Also adds a `?` help dialog listing the keybindings and configured hooks, and a pty regression test that fails if the TUI exits before `q` arrives.
