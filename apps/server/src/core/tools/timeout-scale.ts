/**
 * CPU-sensitive tool timeout scaling for the active worker sandbox profile.
 *
 * The worker job spawner exports the claimed profile's `timeout_scale` as
 * ORCH_TOOL_TIMEOUT_SCALE; an explicit context value wins. Only defaults and
 * floors scale; existing maximum clamps stay authoritative.
 */
import { Config, Effect, Option } from "effect";
import { runSync } from "@server/core/shared/run";

export const TOOL_TIMEOUT_SCALE_ENV = "ORCH_TOOL_TIMEOUT_SCALE";
/** The claimed profile's sandbox CPU count, exported by the worker job spawner. */
export const SANDBOX_CPUS_ENV = "ORCH_SANDBOX_CPUS";

function validScale(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** One env variable through Config; unset (or unreadable) is undefined. */
const envValue = (name: string): Effect.Effect<string | undefined> =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/** The timeout multiplier for a tool call: the context's, else the worker env's, else 1. */
export const toolTimeoutScaleEffect = (context?: { timeoutScale?: number | undefined } | null): Effect.Effect<number> =>
  Effect.gen(function* () {
    return validScale(context?.timeoutScale) ?? validScale(yield* envValue(TOOL_TIMEOUT_SCALE_ENV)) ?? 1;
  });

/** Resolve the timeout multiplier for a tool call; defaults to 1. */
export function toolTimeoutScale(context?: { timeoutScale?: number | undefined } | null): number {
  return runSync(toolTimeoutScaleEffect(context));
}

/** Scale a timeout default or floor, never exceeding `max` when given. */
export function scaleTimeout(value: number, scale: number, max = Number.POSITIVE_INFINITY): number {
  return Math.min(max, Math.round(value * scale));
}

/** The worker sandbox's CPU count from the env, or undefined when unset or not a positive integer. */
export const sandboxCpuCountEffect: Effect.Effect<number | undefined> = envValue(SANDBOX_CPUS_ENV).pipe(
  Effect.map((value) => {
    const raw = value?.trim();
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }),
);

/** The worker sandbox's CPU count from the env, or undefined when unset or not a positive integer. */
export function sandboxCpuCount(): number | undefined {
  return runSync(sandboxCpuCountEffect);
}
