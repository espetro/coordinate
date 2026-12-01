---
"coordinate": minor
---

Make the agent workflow work end to end.

- `coordinate setup` reports what is wired up and, with flags, installs the service, the guard hook and the T3 seats. `doctor` shows the same checks.
- `enqueue --acp` works without a registry file for common coding agents, answers permission requests (`reject` unless `--permission allow`), writes the reply to the job's log and reports clear errors. New: `acp list`, `acp check`, `enqueue --follow` and `wait`.
- `coordinate metrics` reports the work the queue carried. `run` records its grants as events and passes stop signals to the command.
- **Finished jobs, events and logs are now deleted 30 days after their last event**, starting one hour after the daemon starts. Set `ttl = "off"` under `[retention]` to keep them. `prune` deletes on demand.
- Mailbox: mail wakes a job even when it arrives before the job parks, delayed mail wakes its job when due, bare `inbox` reads your own mail, `inbox --ack` records receipts and a starting job is told that mail is waiting.
- Fixes: one terminal event per job, the guard installer handles configs without a `hooks` section, the seat installer can uninstall, and `audit` recognizes more agents.
