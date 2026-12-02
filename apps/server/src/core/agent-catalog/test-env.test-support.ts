import { Config, Effect, Option } from "effect";
import { runSync } from "@server/core/shared/run";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";

/**
 * The environment patches a test applies. `set` patches process.env (an
 * undefined value unsets the variable); `restore` undoes every patch, the
 * last first, so the variables return to what they were before.
 */
export function envPatches(): { set: (patch: Record<string, string | undefined>) => void; restore: () => void } {
  const restores: Array<() => void> = [];
  return {
    set: (patch) => {
      restores.push(applyProcessEnvPatch(patch));
    },
    restore: () => {
      for (const restore of restores.splice(0).reverse()) restore();
    },
  };
}

/** The variable's value now, read through Config; undefined when unset. */
export function envValue(name: string): string | undefined {
  return runSync(Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined)));
}
