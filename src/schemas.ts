// Standard Schema definitions for coordinate's database boundary.
//
// Every row read from SQLite crosses an untyped boundary: the JSON payload
// column and the event data column arrive as strings, and the provider wire
// protocol arrives as JSON too. These schemas give that boundary one place
// where drift is detected instead of silently flowing through a type cast.

import * as v from "@chttp/val";

// The stored job payload. `cmd` is the only required field; the rest depend on
// the job kind. Optional fields use `optional(nullish(...))` because the JSON
// column may omit the key entirely or store an explicit null.
export const PayloadSchema = v.looseObject({
  cmd: v.union([v.string(), v.array(v.string())]),
  cwd: v.optional(v.nullish(v.string())),
  repo: v.optional(v.nullish(v.string())),
  slots: v.optional(v.nullish(v.array(v.string()))),
  session: v.optional(v.nullish(v.string())),
  lane: v.optional(v.nullish(v.string())),
  agent: v.optional(v.nullish(v.string())),
  prompt: v.optional(v.nullish(v.string())),
  registry: v.optional(v.nullish(v.string())),
  provider_task: v.optional(v.nullish(v.string())),
});

// Provider wire claim. Epoch and token fence the settlement so a holder whose
// lease expired cannot settle a task another holder took. Matches
// `ProviderClaim` in `src/provider.ts`.
export const ProviderClaimSchema = v.strictObject({
  epoch: v.number(),
  token: v.string(),
  until: v.string(),
});

// A unit of work a provider offers. Matches `ProviderTask` in `src/provider.ts`.
// The optional columns are optional on the wire, not nullable: the provider
// omits the key when the task has no owner yet.
export const ProviderTaskSchema = v.strictObject({
  id: v.string(),
  state: v.string(),
  epoch: v.number(),
  owner: v.nullish(v.string()),
  needs: v.array(v.string()),
  claimUntil: v.nullish(v.string()),
  result: v.nullish(v.string()),
  reason: v.nullish(v.string()),
  labels: v.record(v.string(), v.string()),
  text: v.string(),
});

// A failure the adapter reports. `claimLost` is the fence signal: the claim is
// over, so the holder must stop. `status` is optional for adapter metadata.
export const WireErrorSchema = v.looseObject({
  code: v.string(),
  message: v.string(),
  claimLost: v.boolean(),
  status: v.optional(v.number()),
});

// One response on the provider wire. A response carries either a result or an
// error, never both. Use looseObject for forward compatibility with adapter extensions.
export const WireResponseSchema = v.looseObject({
  v: v.literal(1),
  id: v.number(),
  result: v.optional(v.any()),
  error: v.optional(WireErrorSchema),
});

// Agent registry entry: the command the daemon spawns for an ACP agent. `args`
// is optional, and when present it is a list of strings.
export const AgentSpecSchema = v.strictObject({
  command: v.string(),
  args: v.optional(v.array(v.string())),
});

// Result of a session/prompt turn. The stop reason may be absent, which the
// ACP lane reads as "end_turn".
export const PromptResultSchema = v.looseObject({
  stopReason: v.optional(v.nullish(v.string())),
});
