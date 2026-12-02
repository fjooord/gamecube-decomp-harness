import { Schema } from "effect"

export const PiSessionStatus = Schema.Literals(["dry_run", "running", "succeeded", "failed"])
export type PiSessionStatus = typeof PiSessionStatus.Type

export const PiRunResult = Schema.Struct({
  sessionId: Schema.mutableKey(Schema.String),
  sessionFile: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  sessionDir: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  outputPath: Schema.mutableKey(Schema.String),
  systemPromptPath: Schema.mutableKey(Schema.String),
  userPromptPath: Schema.mutableKey(Schema.String),
  rawText: Schema.mutableKey(Schema.String),
  dryRun: Schema.mutableKey(Schema.Boolean),
  failed: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  error: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  // Set when the session's final assistant turn ended with a provider error
  // (stopReason "error"), e.g. every retry timed out against the LLM endpoint.
  // The session "completed" from the SDK's perspective but produced no usable turn.
  providerError: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  // Agent Kernel identity of the spawn, set on kernel spawns only (never on
  // dry runs). On a spawn that threw, run and container come from the
  // kernel's onRunStarted callback and are absent if the run never started.
  kernelRunId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  kernelContainerId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  kernelPiSessionId: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type PiRunResult = typeof PiRunResult.Type
