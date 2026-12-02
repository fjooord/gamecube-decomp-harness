import { Effect } from "effect";
import { runSync } from "@server/core/shared/run";
import { GameConfigError } from "./errors.js";
import { sandboxRuntimeOptions, type ResolvedGame, type SandboxRuntimeOptions } from "./resolver.js";

export interface SandboxProvenance extends SandboxRuntimeOptions {
  profile: string;
}

/** Select once when claiming work. Retry provisioning must reuse the captured image. */
export function captureSandboxProvenance(game?: Pick<ResolvedGame, "sandbox"> | null, profile?: string): SandboxProvenance {
  return { profile: profile?.trim() || game?.sandbox.default_profile || "", ...sandboxRuntimeOptions(game, profile) };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (suffix = "") => new GameConfigError({ message: `Invalid sandbox provenance${suffix}` });

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** Decode the provenance stored on a job or claim row (JSON from the database). */
const readSandboxProvenanceEffect = Effect.fn("readSandboxProvenance")(function* (value: unknown) {
  if (value === undefined) return undefined;
  if (!isObject(value)) return yield* invalid();
  const { profile, snapshot_name, snapshot_baked_rev, workspace_root, resource_class } = value;
  if (typeof profile !== "string") return yield* invalid(" profile");
  if (typeof snapshot_name !== "string") return yield* invalid(" snapshot_name");
  if (typeof snapshot_baked_rev !== "string") return yield* invalid(" snapshot_baked_rev");
  if (typeof workspace_root !== "string") return yield* invalid(" workspace_root");
  if (!workspace_root.startsWith("/")) return yield* invalid(" workspace_root");
  if (!isObject(resource_class)) return yield* invalid(" resource_class");
  const { cpu, memory_gib, disk_gib } = resource_class;
  if (!positiveInteger(cpu)) return yield* invalid(" cpu");
  if (!positiveInteger(memory_gib)) return yield* invalid(" memory_gib");
  if (!positiveInteger(disk_gib)) return yield* invalid(" disk_gib");
  return {
    profile,
    snapshot_name,
    snapshot_baked_rev,
    workspace_root,
    resource_class: { cpu, memory_gib, disk_gib },
  } satisfies SandboxProvenance;
});

export function readSandboxProvenance(value: unknown): SandboxProvenance | undefined {
  return runSync(readSandboxProvenanceEffect(value));
}
