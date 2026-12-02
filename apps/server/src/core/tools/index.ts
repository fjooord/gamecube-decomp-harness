/**
 * Public entry point for agent Pi tool composition.
 *
 * Consumers should resolve profiles through this module instead of importing
 * individual tool files directly. That leaves room for game-local overrides,
 * role-specific bundles, and future Pi extension packaging.
 */
export {
  agentToolProfileSummary,
  availableToolsPromptXml,
  buildAgentTools,
  defaultLibrarianToolProfile,
  defaultWorkerToolProfile,
  resolveAgentToolIds,
  resolveAgentToolIdsForContext,
} from "./profiles/index.js";
export type { AgentToolProfileInput, AgentToolRuntimeContext } from "./types.js";
