import { getHarnessState } from "@server/core/harness-state/state.js";
import { openState } from "@server/core/orchestrator-state";
import { recordHarnessSavePointFailureEffect } from "./jobs/harness-save-point.js";
import { randomUUID } from "node:crypto";
import type { GameRuntimeContext } from "@server/core/game-registry";
import type { CliResult } from "@server/infrastructure/shell/ui-command-runner";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { fromPromise, fromSync, reason, type Rejected, runPromise } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

// BoundarySavePointResult stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface BoundarySavePointResult extends JsonObject {
  ok: boolean;
  savePointId: string | null;
  blockerRaised: boolean;
}

export interface SavePointRuntime {
  boundarySavePoint: (paths: GameRuntimeContext, trigger: string, label?: string, commandId?: string) => Promise<BoundarySavePointResult>;
  /** `boundarySavePoint` as an Effect, for Effect callers. */
  boundarySavePointEffect: (paths: GameRuntimeContext, trigger: string, label?: string, commandId?: string) => Effect.Effect<BoundarySavePointResult, SavePointBoundaryError | Rejected>;
  createSavePoint: (body: JsonObject) => Promise<JsonObject>;
  parseCliJsonOutput: (stdout: string) => JsonObject;
}

export interface SavePointRuntimeDeps {
  invalidateCampaignCache: () => void;
  outputTail: (textValue: string, maxLength?: number) => string;
  resolveDashboardGame: (input: JsonObject, options?: { useDefaultGame?: boolean }) => GameRuntimeContext;
  runCli: (command: string[], cwd?: string) => Promise<CliResult>;
  serverJobPath: string;
}

/** A save-point boundary was refused (no game, no harness, unknown trigger) or the capture failed. */
export class SavePointBoundaryError extends Data.TaggedError("SavePointBoundaryError")<{ readonly message: string }> {}

/** Open the state store for one step and close it after, as the try/finally did. */
const withStore = <A, E>(stateDir: string, use: (store: ReturnType<typeof openState>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(fromSync(() => openState(stateDir)), use, (store) => Effect.sync(() => store.db.close()));

const SAVE_POINT_TRIGGERS = new Set(["manual", "init", "pause", "checkpoint", "qa", "ship", "sync", "fresh", "epoch"]);

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function serverJobPrefix(paths: GameRuntimeContext, serverJobPath: string): string[] {
  const command = ["bun", serverJobPath];
  if (paths.game) command.push("--game", paths.game.gameId);
  command.push("--repo-root", paths.repoRoot, "--state-dir", paths.stateDir);
  return command;
}

export function createSavePointRuntime(deps: SavePointRuntimeDeps): SavePointRuntime {
  function parseCliJsonOutput(stdout: string): JsonObject {
    const trimmed = stdout.trim();
    if (!trimmed) return {};
    try {
      return asObject(JSON.parse(trimmed));
    } catch {
      return {};
    }
  }

  const recordBoundaryFailure = (paths: GameRuntimeContext, message: string, commandId: string) => {
    const gameId = paths.game?.gameId;
    if (!gameId) return Effect.succeed(false);
    return withStore(paths.stateDir, (store) => recordHarnessSavePointFailureEffect(store, { gameId, commandId, message }));
  };

  const failedBoundary = (paths: GameRuntimeContext, message: string, commandId: string) => Effect.gen(function* () {
    yield* Effect.sync(() => uiLog("stderr", message));
    return {
      ok: false,
      savePointId: null,
      blockerRaised: yield* recordBoundaryFailure(paths, message, commandId),
    };
  });

  const boundarySavePointEffect = (
    paths: GameRuntimeContext,
    trigger: string,
    label = "",
    commandId = `command-save-point-${randomUUID()}`,
  ) => Effect.gen(function* () {
    const actor = trigger === "manual" ? "operator" : "runner";
    const gameId = paths.game?.gameId;
    if (!gameId) return yield* new SavePointBoundaryError({ message: "Save-point boundary requires a selected game" });
    const canonicalState = yield* withStore(paths.stateDir, (store) => fromSync(() => getHarnessState(store.db, gameId)));
    if (!canonicalState) return yield* new SavePointBoundaryError({ message: `No harness for ${gameId}` });
    const capture = Effect.gen(function* () {
      const canonicalPaths = { ...paths, repoRoot: canonicalState.source.worktree };
      const command = [...serverJobPrefix(canonicalPaths, deps.serverJobPath), "save-point", "--trigger", trigger];
      if (label) command.push("--label", label);
      command.push("--command-id", commandId, "--actor", actor);
      const result = yield* fromPromise(() => deps.runCli(command));
      yield* fromSync(() => deps.invalidateCampaignCache());
      if (result.exitCode !== 0) {
        return yield* failedBoundary(paths, `save-point (${trigger}) failed (${result.exitCode}): ${deps.outputTail(result.stderr || result.stdout, 800)}`, commandId);
      }
      const parsed = parseCliJsonOutput(result.stdout);
      const savePointId = stringValue(asObject(parsed.savePoint).id) || null;
      if (!savePointId) {
        return yield* failedBoundary(paths, `save-point (${trigger}) failed: command succeeded without a save-point id`, commandId);
      }
      yield* Effect.sync(() => uiLog("ui", `save-point (${trigger}) recorded`));
      return { ok: true, savePointId, blockerRaised: parsed.blockerRaised === true };
    });
    // Any failure of the capture becomes a failed result with a recorded blocker, as the catch clause did.
    return yield* capture.pipe(Effect.catchCause((cause) => {
      const error = reason(cause);
      return failedBoundary(paths, `save-point (${trigger}) failed: ${error instanceof Error ? error.message : String(error)}`, commandId);
    }));
  });

  async function boundarySavePoint(
    paths: GameRuntimeContext,
    trigger: string,
    label = "",
    commandId = `command-save-point-${randomUUID()}`,
  ): Promise<BoundarySavePointResult> {
    return runPromise(boundarySavePointEffect(paths, trigger, label, commandId));
  }

  const createSavePointEffect = (body: JsonObject) => Effect.gen(function* () {
    const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
    const trigger = stringValue(body.trigger, "manual");
    if (!SAVE_POINT_TRIGGERS.has(trigger)) return yield* new SavePointBoundaryError({ message: `Unknown save-point trigger: ${trigger}` });
    const commandId = stringValue(body.commandId, stringValue(body.command_id)).trim() || `command-save-point-${randomUUID()}`;
    const label = stringValue(body.label).trim() || (trigger === "manual" ? `manual-${commandId}` : "");
    const result: JsonObject = yield* boundarySavePointEffect(paths, trigger, label, commandId);
    if (!result.ok) return yield* new SavePointBoundaryError({ message: "save-point failed; see process logs" });
    return result;
  });

  async function createSavePoint(body: JsonObject): Promise<JsonObject> {
    return runPromise(createSavePointEffect(body));
  }

  return {
    boundarySavePoint,
    boundarySavePointEffect,
    createSavePoint,
    parseCliJsonOutput,
  };
}
