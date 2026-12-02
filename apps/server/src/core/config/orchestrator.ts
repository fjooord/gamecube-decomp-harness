import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Data, Effect, Schema } from "effect";
import { fromSync, runSync } from "@server/core/shared/run";

export const DEFAULT_STATE_DIR_NAME = "runtime/state";

export const OrchestratorConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Optional explicit location; relative paths resolve against the orchestrator root. */
  stateDir: Schema.optionalKey(Schema.String),
});
export type OrchestratorConfig = typeof OrchestratorConfig.Type;

/** config/orchestrator.json is missing a required shape, or names an unknown field. */
export class OrchestratorConfigError extends Data.TaggedError("OrchestratorConfigError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const decodeConfig = Schema.decodeUnknownEffect(OrchestratorConfig, { onExcessProperty: "error" });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readOrchestratorConfigEffect = Effect.fn("readOrchestratorConfig")(function* (root: string) {
  const path = resolve(root, "config/orchestrator.json");
  if (!existsSync(path)) return { schemaVersion: 1 } satisfies OrchestratorConfig;
  const value: unknown = yield* fromSync(() => JSON.parse(readFileSync(path, "utf8")));
  if (!isRecord(value)) return yield* new OrchestratorConfigError({ message: `Invalid orchestrator config: ${path}` });
  if (value.schemaVersion !== 1) {
    return yield* new OrchestratorConfigError({ message: `Unsupported orchestrator schemaVersion: ${path}` });
  }
  for (const key of Object.keys(value)) {
    if (key !== "schemaVersion" && key !== "stateDir") {
      return yield* new OrchestratorConfigError({ message: `Unknown orchestrator config field: ${key}` });
    }
  }
  if (value.stateDir !== undefined && (typeof value.stateDir !== "string" || !value.stateDir.trim())) {
    return yield* new OrchestratorConfigError({ message: `Invalid orchestrator stateDir: ${path}` });
  }
  return yield* decodeConfig(value).pipe(
    Effect.mapError((cause) => new OrchestratorConfigError({ message: `Invalid orchestrator config: ${path}`, cause })),
  );
});

export function readOrchestratorConfig(root: string): OrchestratorConfig {
  return runSync(readOrchestratorConfigEffect(root));
}

export function resolveLocalEnvPath(root: string): string {
  return resolve(root, "config/local.env");
}

/** Resolve without creating directories, opening databases, or migrating data. */
export const resolveOrchestratorLayoutEffect = Effect.fn("resolveOrchestratorLayout")(
    function* (root: string, stateDirOverride?: string) {
      const packageRoot = resolve(root);
      const config = yield* readOrchestratorConfigEffect(packageRoot);
      const explicit = stateDirOverride ?? config.stateDir;
      if (explicit !== undefined && !explicit.trim()) {
        return yield* new OrchestratorConfigError({ message: "Orchestrator state directory must not be empty" });
      }
      const stateDir = resolve(packageRoot, explicit ?? DEFAULT_STATE_DIR_NAME);
      return {
        packageRoot,
        configPath: resolve(packageRoot, "config/orchestrator.json"),
        localEnvPath: resolveLocalEnvPath(packageRoot),
        stateDir,
        // Agent Kernel owns this path independently of orchestrator state migration.
        piSessionsDir: resolve(packageRoot, ".pi-sessions"),
      };
    },
);

export function resolveOrchestratorLayout(root: string, stateDirOverride?: string) {
  return runSync(resolveOrchestratorLayoutEffect(root, stateDirOverride));
}
