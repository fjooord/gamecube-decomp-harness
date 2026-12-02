import {
  defineAgent as defineKernelAgent,
  type AgentManifest,
  type AgentPrivateTools,
  type NormalizedAgentManifest,
} from "@codecaine-ai/agent-kernel/agent-definition";
import type { AgentContextResolver } from "@codecaine-ai/agent-kernel/context";
import type { PromptDocument } from "@codecaine-ai/prompt-kit";
import { Data, Effect } from "effect";
import { fromSync, runSync } from "@server/core/shared/run";

export interface HarnessAgentSidecars<TRuntime = unknown> {
  prompt: PromptDocument | string;
  context: AgentContextResolver | null;
  tools: AgentPrivateTools<TRuntime> | null;
  canSpawnSubagent: false;
}

export type HarnessAgentDefinition<TRuntime = unknown> =
  NormalizedAgentManifest & HarnessAgentSidecars<TRuntime>;

export type HarnessAgentConfig<TRuntime = unknown> =
  AgentManifest & HarnessAgentSidecars<TRuntime>;

/** A harness catalog agent definition breaks a catalog rule. */
export class HarnessAgentDefinitionError extends Data.TaggedError("HarnessAgentDefinitionError")<{ readonly message: string }> {}

/**
 * Validate the live kernel's pure manifest, then retain the harness-owned
 * prompt/context/tools sidecars used by the in-process catalog conversion.
 */
export const defineHarnessAgentEffect = <TRuntime = unknown>(config: HarnessAgentConfig<TRuntime>) =>
  Effect.gen(function* () {
    const { prompt, context, tools, canSpawnSubagent, ...manifest } = config;
    if (canSpawnSubagent !== false) {
      return yield* new HarnessAgentDefinitionError({ message: "Harness catalog agents cannot spawn subagents" });
    }
    const normalized = yield* fromSync(() => defineKernelAgent(manifest));
    const definition: HarnessAgentDefinition<TRuntime> = {
      ...normalized,
      prompt,
      context,
      tools,
      canSpawnSubagent: false,
    };
    return definition;
  });

export function defineHarnessAgent<TRuntime = unknown>(
  config: HarnessAgentConfig<TRuntime>,
): HarnessAgentDefinition<TRuntime> {
  return runSync(defineHarnessAgentEffect(config));
}
