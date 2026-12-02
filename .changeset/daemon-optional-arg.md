---
"coordinate": patch
---

Fix the compiled daemon failing to start with `expected string at $[0], got null`. The library hands an absent optional positional over as null, and the native binary's type claim rejects it before the string cast; the daemon handler now normalizes the slot before indexing.
