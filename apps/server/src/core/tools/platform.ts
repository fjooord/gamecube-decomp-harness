import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gameLayoutPath } from "../game-registry/config.js";
import { Config, Data, Effect, Option, Schema } from "effect"
import { runSync } from "@server/core/shared/run"

export const TOOL_PLATFORMS = ["darwin-x86_64", "linux-i686", "linux-x86_64"] as const;

export type ToolPlatform = (typeof TOOL_PLATFORMS)[number];

export const ToolPlatformResolutionOptions = Schema.Struct({
  /** Explicit execution target. ORCH_TOOL_PLATFORM overrides this for test runs. */
  targetPlatform: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  /** Injectable environment override; undefined reads process.env. */
  override: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  hostPlatform: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  hostArch: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ToolPlatformResolutionOptions = typeof ToolPlatformResolutionOptions.Type

export interface StateToolArtifactOptions {
  stateDir: string;
  gameDir?: string | undefined;
  toolsRoot?: string | undefined;
  name: string;
  platform: ToolPlatform;
  /** Optional path within a directory artifact, such as `wibo`. */
  relativePath?: string;
  hostPlatform?: string;
  hostArch?: string;
}

export function gameToolsRoot(options: Pick<StateToolArtifactOptions, "stateDir" | "gameDir" | "toolsRoot">): string {
  if (options.toolsRoot) return resolve(options.gameDir ?? options.stateDir, options.toolsRoot);
  if (options.gameDir) return gameLayoutPath(options.gameDir, "runtime/tools");
  return resolve(dirname(options.stateDir), "tools");
}

function isToolPlatform(value: string): value is ToolPlatform {
  return (TOOL_PLATFORMS as readonly string[]).includes(value);
}

/** A tool platform override is invalid, or the host has no tool platform. */
export class ToolPlatformError extends Data.TaggedError("ToolPlatformError")<{ readonly message: string }> {}

const parseToolPlatform = (value: string, source: string): Effect.Effect<ToolPlatform, ToolPlatformError> =>
  isToolPlatform(value)
    ? Effect.succeed(value)
    : Effect.fail(new ToolPlatformError({ message: `Invalid ${source} ${JSON.stringify(value)}; expected one of ${TOOL_PLATFORMS.join(", ")}` }));

function hostToolPlatformOrNull(hostPlatform: string, hostArch: string): ToolPlatform | null {
  // The existing Darwin artifacts are x86_64 Mach-O executables and run on
  // Apple Silicon through Rosetta, so Darwin intentionally keeps that artifact id.
  if (hostPlatform === "darwin") return "darwin-x86_64";
  if (hostPlatform === "linux" && hostArch === "ia32") return "linux-i686";
  if (hostPlatform === "linux" && hostArch === "x64") return "linux-x86_64";
  return null;
}

const hostToolPlatformEffect = (hostPlatform: string, hostArch: string): Effect.Effect<ToolPlatform, ToolPlatformError> => {
  const resolved = hostToolPlatformOrNull(hostPlatform, hostArch);
  if (resolved) return Effect.succeed(resolved);
  return Effect.fail(new ToolPlatformError({
    message: `Unsupported host tool platform ${hostPlatform}/${hostArch}; set ORCH_TOOL_PLATFORM to one of ${TOOL_PLATFORMS.join(", ")}`,
  }));
};

export function hostToolPlatform(hostPlatform: string = process.platform, hostArch: string = process.arch): ToolPlatform {
  return runSync(hostToolPlatformEffect(hostPlatform, hostArch));
}

/** ORCH_TOOL_PLATFORM through Config; unset is undefined. */
const toolPlatformEnv: Effect.Effect<string | undefined, Config.ConfigError> =
  Config.option(Config.String("ORCH_TOOL_PLATFORM")).pipe(Effect.map(Option.getOrUndefined));

/**
 * The execution target: an explicit or ORCH_TOOL_PLATFORM override, then the
 * target platform, then the host's own platform.
 */
export const resolveToolPlatformEffect = (
  options: ToolPlatformResolutionOptions = {},
): Effect.Effect<ToolPlatform, ToolPlatformError | Config.ConfigError> => Effect.gen(function* () {
  const override = options.override === undefined ? yield* toolPlatformEnv : options.override;
  if (override?.trim()) return yield* parseToolPlatform(override.trim(), "ORCH_TOOL_PLATFORM");
  if (options.targetPlatform?.trim()) return yield* parseToolPlatform(options.targetPlatform.trim(), "tool platform");
  return yield* hostToolPlatformEffect(options.hostPlatform ?? process.platform, options.hostArch ?? process.arch);
});

export function resolveToolPlatform(options: ToolPlatformResolutionOptions = {}): ToolPlatform {
  return runSync(resolveToolPlatformEffect(options));
}

export function isHostToolPlatform(
  platform: ToolPlatform,
  hostPlatform: string = process.platform,
  hostArch: string = process.arch,
): boolean {
  return platform === hostToolPlatformOrNull(hostPlatform, hostArch);
}

export function stateToolArtifactCandidates(options: StateToolArtifactOptions): string[] {
  const suffix = options.relativePath ? [options.relativePath] : [];
  const toolsRoot = gameToolsRoot(options);
  const candidates = [resolve(toolsRoot, `${options.name}-${options.platform}`, ...suffix)];
  if (isHostToolPlatform(options.platform, options.hostPlatform, options.hostArch)) {
    candidates.push(resolve(toolsRoot, options.name, ...suffix));
  }
  return candidates;
}

export function resolveStateToolArtifact(options: StateToolArtifactOptions): string | null {
  return stateToolArtifactCandidates(options).find((candidate) => existsSync(candidate)) ?? null;
}

export function requiredStateToolArtifactError(options: StateToolArtifactOptions): Error {
  const expected = resolve(
    gameToolsRoot(options),
    `${options.name}-${options.platform}`,
    ...(options.relativePath ? [options.relativePath] : []),
  );
  const legacy = resolve(gameToolsRoot(options), options.name, ...(options.relativePath ? [options.relativePath] : []));
  const hostPlatform = options.hostPlatform ?? process.platform;
  const hostArch = options.hostArch ?? process.arch;
  const host = hostToolPlatformOrNull(hostPlatform, hostArch) ?? `${hostPlatform}/${hostArch} (unsupported)`;
  return new Error(
    `Required tool artifact ${JSON.stringify(options.name)} for execution target ${options.platform} is missing at ${expected}. ` +
      `The unsuffixed artifact ${legacy} is only a fallback for the host tool platform ${host}.`,
  );
}
