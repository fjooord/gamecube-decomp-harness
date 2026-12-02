/**
 * Shared types for composing Pi custom tools from reusable agent capabilities.
 *
 * The orchestrator keeps this interface intentionally small instead of tying
 * every caller to Pi SDK internals. The objects still match the SDK's custom
 * tool shape at runtime, while agent code can resolve tools by id, role, and
 * game context.
 */
import type { RunGameMetadata, RuntimeAgentRole } from "@server/core/shared/types";
import type { SandboxHandle } from "@server/core/job-queue/sandbox.js";
import type { RequestWriteSetWideningHandler } from "@server/core/harness-runtime/run-state/write-set-widening.js";
import type { ToolPlatform } from "./platform.js";
import { Schema } from "effect"

// TODO(port:S-STRUCT) AgentToolRuntimeContext stays a TypeScript type: it uses the imported type RuntimeAgentRole.
export interface AgentToolRuntimeContext {
  role: RuntimeAgentRole;
  cwd: string;
  repoRoot: string;
  /** Host game checkout for host-executed tools; `repoRoot` may be a sandbox path. */
  hostRepoRoot?: string;
  stateDir?: string;
  /** Checkout pinned by a librarian pass for source views and canonical evidence. */
  knowledgeCheckoutRoot?: string;
  game?: RunGameMetadata;
  toolPlatform?: ToolPlatform;
  worktreeId?: string;
  packet?: Record<string, unknown>;
  initialBoardPath?: string;
  workerLogDir?: string;
  /** Authoritative target claim id; stamped into tool telemetry, never model-authored. */
  claimId?: string;
  /** Worker repair-loop attempt index for tool telemetry. */
  attemptIndex?: number;
  /** Authoritative sandbox handle, present only for sandbox-class worker claims. */
  sandboxHandle?: SandboxHandle;
  /** Worker-startup sandbox probe result for the instrumented MWCC compiler. */
  mwccDebugProvisioned?: boolean;
  /** Active sandbox profile's CPU-sensitive tool timeout multiplier (default 1). */
  timeoutScale?: number;
  /** Claim-authorized in-session write-set widening callback. */
  requestWriteSetWidening?: RequestWriteSetWideningHandler;
}

export const PiToolTextContent = Schema.Struct({
  type: Schema.mutableKey(Schema.Literal("text")),
  text: Schema.mutableKey(Schema.String)
})
export type PiToolTextContent = typeof PiToolTextContent.Type

export const PiToolResult = Schema.Struct({
  content: Schema.mutableKey(Schema.mutable(Schema.Array(PiToolTextContent))),
  details: Schema.mutableKey(Schema.optionalKey(Schema.Unknown))
})
export type PiToolResult = typeof PiToolResult.Type

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: Record<string, unknown>;
  executionMode?: "parallel" | "sequential";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<PiToolResult>;
}

export interface AgentToolRegistration {
  id: string;
  purpose: string;
  allowedRoles?: RuntimeAgentRole[];
  capabilities: string[];
  create(context: AgentToolRuntimeContext): PiToolDefinition;
}

export const AgentToolProfileInput = Schema.Struct({
  replace: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  enable: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  disable: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))))
})
export type AgentToolProfileInput = typeof AgentToolProfileInput.Type

export const AgentToolPromptMetadata = Schema.Struct({
  provider: Schema.mutableKey(Schema.String),
  type: Schema.mutableKey(Schema.String),
  useWhen: Schema.mutableKey(Schema.String)
})
export type AgentToolPromptMetadata = typeof AgentToolPromptMetadata.Type
