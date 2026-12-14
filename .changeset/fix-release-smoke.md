---
"coordinate": patch
---

Fix the release pipeline's darwin-arm64 native smoke job: build the SQLite shim archive with libtool so a GNU ar earlier in PATH cannot produce an archive Apple's linker cannot read.
