import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, type Rejected, runPromise, runSync, tryCatch } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const SOURCE_STAGES = ["acquisition", "import", "search_index", "curation"] as const;
export type SourceStage = typeof SOURCE_STAGES[number];
// SourceDefinition stays a TypeScript type: it uses SourceStage, which stays a TypeScript type.
export interface SourceDefinition {
  identity: { game_id: string; source_id: string; kind: "pr" | "discord" | "wiki"; upstream: string };
  configuration: {
    enabled: boolean;
    adapter: string;
    adapter_version: string;
    scope: Record<string, unknown>;
    credential_ref?: string | null;
    refresh: "each_sync" | "explicit";
    required_stage: SourceStage | null;
    reason?: string;
  };
}
export const SourceCapture = Schema.Struct({
  acquisition_origin: Schema.mutableKey(Schema.optionalKey(Schema.Literals(["local_mirror", "upstream"]))),
  upstream_refreshed: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  manifest: Schema.mutableKey(Schema.String),
  content_hashes: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  revisions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  cursor: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type SourceCapture = typeof SourceCapture.Type
export const SourceStageState = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["pending", "running", "complete", "failed", "unavailable"])),
  counts: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Number)))),
  reason: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type SourceStageState = typeof SourceStageState.Type
// SourceState stays a TypeScript type: it uses `SourceDefinition["identity"]`, which has no exact Schema.
export interface SourceState {
  identity: SourceDefinition["identity"];
  configuration_hash: string;
  operation_id: string;
  capture?: SourceCapture;
  stages: Record<SourceStage, SourceStageState>;
  readiness: "pending" | "ready" | "disabled" | "unavailable" | "blocked";
  reason?: string | undefined;
}
export const SourceStageResult = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["complete", "pending", "unavailable"])),
  counts: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Number)))),
  reason: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  capture: Schema.mutableKey(Schema.optionalKey(SourceCapture))
})
export type SourceStageResult = typeof SourceStageResult.Type
export interface SourceStageContext {
  source: SourceDefinition;
  capture?: SourceCapture;
  /** Adapters must use this key to deduplicate side effects after interrupted publication. */
  idempotencyKey: string;
  /** Persist partial acquisition without claiming its remaining pages are complete. */
  checkpoint(capture: SourceCapture): void;
}
export type SourceAdapter = Partial<Record<SourceStage, (context: SourceStageContext) => Promise<SourceStageResult>>>;
// SourcePipelineOptions stays a TypeScript type: it uses SourceDefinition, which stays a TypeScript type.
export interface SourcePipelineOptions {
  gameId: string;
  stateRoot: string;
  operationId: string;
  sources: SourceDefinition[];
  mode: "bootstrap" | "sync";
  adapters: Record<string, SourceAdapter>;
  /** Explicitly refresh selected sources during an incremental Sync. */
  refreshSourceIds?: string[];
  runCuration?: boolean;
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function hash(value: unknown): string { return createHash("sha256").update(stable(value)).digest("hex"); }
/** A source definition, a stage result or the pipeline lock is invalid. */
export class SourceConfigError extends Data.TaggedError("SourceConfigError")<{ readonly message: string }> {}

const sourceError = (message: string) => new SourceConfigError({ message });

const identifier = (value: string): Effect.Effect<void, SourceConfigError> =>
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) ? Effect.void : Effect.fail(sourceError(`Invalid source/game identifier: ${value}`));

export const validateSourceDefinitionsEffect = (gameId: string, sources: SourceDefinition[]): Effect.Effect<void, SourceConfigError> =>
  Effect.gen(function* () {
    yield* identifier(gameId);
    const ids = new Set<string>();
    for (const source of sources) {
      yield* identifier(source.identity.source_id);
      if (source.identity.game_id !== gameId) return yield* sourceError(`Source ${source.identity.source_id} belongs to ${source.identity.game_id}, not ${gameId}`);
      if (ids.has(source.identity.source_id)) return yield* sourceError(`Duplicate source ${source.identity.source_id}`);
      ids.add(source.identity.source_id);
      if (!["pr", "discord", "wiki"].includes(source.identity.kind) || !source.identity.upstream?.trim()) return yield* sourceError("Source kind and upstream are required");
      const config = source.configuration;
      if (typeof config.enabled !== "boolean" || !config.adapter?.trim() || !config.adapter_version?.trim()) return yield* sourceError("Source adapter and version are required");
      if (!config.scope || typeof config.scope !== "object" || Array.isArray(config.scope)) return yield* sourceError("Source scope must be an object");
      if (!["each_sync", "explicit"].includes(config.refresh)) return yield* sourceError("Invalid source refresh policy");
      if (config.required_stage !== null && !SOURCE_STAGES.includes(config.required_stage)) return yield* sourceError("Invalid required source stage");
      if (!config.enabled && !config.reason?.trim()) return yield* sourceError(`Disabled source ${source.identity.source_id} requires a reason`);
    }
  });

export function validateSourceDefinitions(gameId: string, sources: SourceDefinition[]): void {
  runSync(validateSourceDefinitionsEffect(gameId, sources));
}
function initial(source: SourceDefinition, operationId: string): SourceState {
  return {
    identity: source.identity, configuration_hash: hash(source), operation_id: operationId,
    stages: Object.fromEntries(SOURCE_STAGES.map(stage => [stage, { status: "pending" }])) as SourceState["stages"],
    readiness: source.configuration.enabled ? "pending" : "disabled",
    ...(!source.configuration.enabled ? { reason: source.configuration.reason } : {}),
  };
}
function readiness(source: SourceDefinition, state: SourceState): void {
  if (!source.configuration.enabled) { state.readiness = "disabled"; state.reason = source.configuration.reason; return; }
  const gate = source.configuration.required_stage;
  const required = gate === null ? [] : SOURCE_STAGES.slice(0, SOURCE_STAGES.indexOf(gate) + 1);
  const failure = required.find(stage => ["failed", "unavailable"].includes(state.stages[stage].status));
  if (failure) { state.readiness = "blocked"; state.reason = `${failure}: ${state.stages[failure].reason}`; return; }
  if (gate !== null && required.every(stage => state.stages[stage].status === "complete")) { state.readiness = "ready"; delete state.reason; return; }
  const unavailable = SOURCE_STAGES.find(stage => state.stages[stage].status === "unavailable");
  if (unavailable) { state.readiness = "unavailable"; state.reason = state.stages[unavailable].reason; return; }
  state.readiness = required.every(stage => state.stages[stage].status === "complete") ? "ready" : "pending";
  delete state.reason;
}
function publish(path: string, state: SourceState): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${path}.tmp`, path);
}

/** No acquisition is implicit: the configured, versioned adapter owns every stage. */
export function runSourcePipeline(options: SourcePipelineOptions): Promise<{ ready: boolean; sources: SourceState[] }> {
  return runPromise(runSourcePipelineEffect(options));
}

/** Runs one stage through its adapter and records its outcome on `state`. Any failure of the stage marks it failed. */
const runStage = (
  stage: SourceStage,
  run: NonNullable<SourceAdapter[SourceStage]>,
  context: { source: SourceDefinition; state: SourceState; previous: SourceState | undefined; configHash: string; operationId: string; save: () => void },
): Effect.Effect<void> => {
  const { source, state, previous, configHash, save } = context;
  const capture = state.capture ?? previous?.capture;
  const stageContext: SourceStageContext = {
    source,
    ...(capture ? { capture } : {}),
    idempotencyKey: hash([source.identity, configHash, context.operationId, stage]),
    checkpoint(next) {
      // The adapter calls this synchronously; a checkpoint outside acquisition is an adapter bug.
      invariant(stage === "acquisition", "Only acquisition can checkpoint a capture");
      state.capture = next; save();
    },
  };
  return tryCatch(
    Effect.gen(function* () {
      const result = yield* fromPromise(() => run(stageContext));
      if (!["complete", "pending", "unavailable"].includes(result.status)) return yield* sourceError("Invalid source stage result");
      if (result.status === "unavailable" && !result.reason?.trim()) return yield* sourceError("Unavailable source stage requires a reason");
      if (result.capture) state.capture = result.capture;
      if (stage === "acquisition" && result.status === "complete" && !state.capture?.manifest) return yield* sourceError("Acquisition requires a capture manifest");
      state.stages[stage] = {
        status: result.status,
        ...(result.counts !== undefined ? { counts: result.counts } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
      if (stage === "acquisition" && result.status === "complete" && previous?.configuration_hash === configHash && previous.capture?.manifest === state.capture?.manifest) {
        for (const downstream of SOURCE_STAGES.slice(1)) {
          if (previous.stages[downstream].status === "complete") state.stages[downstream] = previous.stages[downstream];
        }
      }
    }),
    (error) => Effect.sync(() => {
      state.stages[stage] = { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }),
  );
};

export const runSourcePipelineEffect = (
  options: SourcePipelineOptions,
): Effect.Effect<{ ready: boolean; sources: SourceState[] }, SourceConfigError | Rejected> => Effect.gen(function* () {
  yield* validateSourceDefinitionsEffect(options.gameId, options.sources);
  if (!options.operationId.trim()) return yield* sourceError("Source operation ID is required");
  const root = join(options.stateRoot, "sources", options.gameId);
  const lock = join(root, ".lock");
  yield* fromSync(() => {
    mkdirSync(root, { recursive: true });
    // Exclusive creation avoids concurrent writers racing durable checkpoints. A crashed
    // owner can be recovered only after the supervising process verifies it has stopped.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, operationId: options.operationId }), { flag: "wx" });
  });
  return yield* Effect.gen(function* () {
    const states: SourceState[] = [];
    for (const source of options.sources) {
      const directory = join(root, source.identity.source_id);
      const latestPath = join(directory, "latest.json");
      const previous = yield* fromSync(() => {
        mkdirSync(directory, { recursive: true });
        return existsSync(latestPath) ? JSON.parse(readFileSync(latestPath, "utf8")) as SourceState : undefined;
      });
      const refresh = options.mode === "bootstrap" || source.configuration.refresh === "each_sync" || options.refreshSourceIds?.includes(source.identity.source_id);
      const configHash = hash(source);
      if (!refresh && previous?.configuration_hash === configHash) { states.push(previous); continue; }
      const path = join(directory, `${hash([configHash, options.operationId])}.json`);
      const state = yield* fromSync(() => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as SourceState : initial(source, options.operationId));
      const save = () => { readiness(source, state); publish(path, state); publish(latestPath, state); };
      yield* fromSync(save);
      if (source.configuration.enabled) {
        const adapter = options.adapters[`${source.configuration.adapter}@${source.configuration.adapter_version}`];
        for (const stage of SOURCE_STAGES) {
          if (stage === "curation" && !options.runCuration && source.configuration.required_stage !== "curation") break;
          if (state.stages[stage].status === "complete") continue;
          const run = adapter?.[stage];
          if (!run) {
            state.stages[stage] = { status: "unavailable", reason: `No ${stage} adapter for ${source.configuration.adapter}@${source.configuration.adapter_version}` };
            yield* fromSync(save);
            break;
          }
          state.stages[stage] = { status: "running" };
          yield* fromSync(save);
          yield* runStage(stage, run, { source, state, previous, configHash, operationId: options.operationId, save });
          yield* fromSync(save);
          if (state.stages[stage].status !== "complete") break;
        }
      }
      states.push(state);
    }
    const ready = states.every((state, index) => {
      const configuration = options.sources[index]?.configuration;
      return !configuration?.enabled || configuration.required_stage === null || state.readiness === "ready";
    });
    return { ready, sources: states };
  }).pipe(Effect.ensuring(Effect.sync(() => rmSync(lock))));
});

/** Recovery is explicit and verifies both the recorded owner and that it is dead. */
export function recoverSourcePipelineLock(input: { stateRoot: string; gameId: string; expectedPid: number; expectedOperationId: string }): void {
  runSync(recoverSourcePipelineLockEffect(input));
}

export const recoverSourcePipelineLockEffect = (
  input: { stateRoot: string; gameId: string; expectedPid: number; expectedOperationId: string },
): Effect.Effect<void, SourceConfigError | Rejected> => Effect.gen(function* () {
  yield* identifier(input.gameId);
  const path = join(input.stateRoot, "sources", input.gameId, ".lock");
  const text = yield* fromSync(() => readFileSync(path, "utf8"));
  const lock = yield* fromSync(() => JSON.parse(text) as { pid: number; operationId: string });
  if (lock.pid !== input.expectedPid || lock.operationId !== input.expectedOperationId) return yield* sourceError("Source lock ownership changed");
  if (!Number.isInteger(lock.pid) || lock.pid <= 0) return yield* sourceError("Source lock has no valid owner PID");
  const alive = yield* fromSync(() => process.kill(lock.pid, 0)).pipe(
    Effect.as(true),
    Effect.catch((error) => (error.cause as NodeJS.ErrnoException).code === "ESRCH" ? Effect.succeed(false) : Effect.fail(error)),
  );
  if (alive) return yield* sourceError(`Source lock owner ${lock.pid} is still running`);
  if ((yield* fromSync(() => readFileSync(path, "utf8"))) !== text) return yield* sourceError("Source lock ownership changed");
  yield* fromSync(() => rmSync(path));
});
