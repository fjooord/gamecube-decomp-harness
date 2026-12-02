import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";

import {
  planBoundarySync,
  planBoundarySyncEffect,
  type BoundarySyncPlan,
  type BoundaryTargetState,
} from "@server/core/harness-runtime/phases/running/epochs/boundary-sync.js";
import { booleanArg, syncMergePolicyArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { matchingSyncMergePolicy } from "@server/core/game-registry/resolver.js";
import { steeringGateActive } from "@server/core/tools/steering-gate.js";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The dry-run state cannot be read: no database, no single game harness, no anchor, or a run of another game. */
export class BoundarySyncStateError extends Data.TaggedError("BoundarySyncStateError")<{ readonly message: string }> {}

/** boundary-sync was called without --dry-run, or with --run-id but no value. */
export class BoundarySyncUsageError extends Data.TaggedError("BoundarySyncUsageError")<{ readonly message: string }> {}

const stateError = (message: string) => new BoundarySyncStateError({ message });

// BoundarySyncDryRunState stays a TypeScript type: it uses the imported type BoundaryTargetState.
interface BoundarySyncDryRunState {
  anchorSha: string;
  targets: BoundaryTargetState[];
}

type PlanBoundarySync = typeof planBoundarySync;

interface TargetRow {
  target_key: string;
  source_path: string;
  unit: string;
  symbol: string;
  exact: number;
  best_score: number | null;
}

export function loadBoundarySyncDryRunState(stateDir: string, gameId?: string, runId?: string): BoundarySyncDryRunState {
  return runSync(loadBoundarySyncDryRunStateEffect(stateDir, gameId, runId));
}

export const loadBoundarySyncDryRunStateEffect = (stateDir: string, gameId?: string, runId?: string) => Effect.gen(function* () {
  const databasePath = resolve(stateDir, "orchestrator.sqlite");
  if (!existsSync(databasePath)) return yield* stateError(`Boundary sync state database not found: ${databasePath}`);
  const db = yield* fromSync(() => new Database(databasePath, { readonly: true, strict: true }));
  return yield* Effect.gen(function* () {
    const owners = yield* fromSync(() => db.query(`SELECT game_id, state_json FROM harness_state
      WHERE (?1 IS NULL OR game_id = ?1)`).all(gameId ?? null) as Array<{ game_id: string; state_json: string }>);
    const owner = owners[0];
    if (owners.length !== 1 || owner === undefined) return yield* stateError(`Boundary target discovery requires one game harness; found ${owners.length}`);
    const state = yield* fromSync(() => JSON.parse(owner.state_json) as { source: { upstream_revision: string | null } });
    const anchorSha = state.source.upstream_revision;
    if (!anchorSha) return yield* stateError(`No accepted upstream anchor found for game ${owner.game_id}`);
    if (runId) {
      const run = yield* fromSync(() => db.query("SELECT game_id FROM runs WHERE id = ?").get(runId) as { game_id: string | null } | null);
      if (!run) return yield* stateError(`Boundary target discovery run not found: ${runId}`);
      if (run.game_id !== owner.game_id) return yield* stateError(`Boundary target discovery run ${runId} does not belong to game ${owner.game_id}`);
    }

    const rows = yield* fromSync(() => db.query(`
      SELECT et.target_key, et.source_path, et.unit, et.symbol,
             ws.exact, ws.best_score
      FROM epoch_targets et
      JOIN worker_state ws ON ws.epoch_target_id = et.id
      JOIN runs r ON r.id = et.run_id
      WHERE r.game_id = ?1
        AND ws.best_checkpoint_id IS NOT NULL
      ORDER BY CASE WHEN et.run_id = ?2 THEN 0 ELSE 1 END,
               ws.ended_at DESC, ws.started_at DESC
    `).all(owner.game_id, runId ?? null) as TargetRow[]);
    const byTarget = new Map<string, BoundaryTargetState>();
    for (const row of rows) {
      if (byTarget.has(row.target_key)) continue;
      byTarget.set(row.target_key, {
        targetKey: row.target_key,
        sourcePath: row.source_path,
        unit: row.unit,
        symbol: row.symbol,
        priorKind: row.exact ? "match" : "improvement",
        priorScore: row.best_score,
      });
    }
    const result: BoundarySyncDryRunState = { anchorSha, targets: [...byTarget.values()] };
    return result;
  }).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});

export interface BoundarySyncDependencies {
  loadState?: typeof loadBoundarySyncDryRunState;
  plan?: PlanBoundarySync;
  print?: (plan: BoundarySyncPlan) => void;
}

export function boundarySync(
  globals: GlobalArgs,
  args: Map<string, string | true>,
  dependencies: BoundarySyncDependencies = {},
): Promise<void> {
  return runPromise(boundarySyncEffect(globals, args, dependencies));
}

export const boundarySyncEffect = (
  globals: GlobalArgs,
  args: Map<string, string | true>,
  dependencies: BoundarySyncDependencies = {},
) => Effect.gen(function* () {
  if (!(yield* fromSync(() => booleanArg(args, "--dry-run")))) {
    return yield* new BoundarySyncUsageError({ message: "Usage: boundary-sync --dry-run [--run-id <id>]" });
  }
  const runIdArg = args.get("--run-id");
  if (runIdArg === true) return yield* new BoundarySyncUsageError({ message: "Missing value for --run-id. Usage: boundary-sync --dry-run [--run-id <id>]" });
  const gameId = globals.game?.gameId ?? globals.gameId;
  const loadState = dependencies.loadState;
  const state = loadState === undefined
    ? yield* loadBoundarySyncDryRunStateEffect(globals.stateDir, gameId, runIdArg)
    : yield* fromSync(() => loadState(globals.stateDir, gameId, runIdArg));
  const planInput: Parameters<PlanBoundarySync>[0] = {
    repoRoot: globals.repoRoot,
    anchorSha: state.anchorSha,
    targets: state.targets,
    dryRun: true,
    // SMS tracks upstream/main; the planner would otherwise fetch origin/master.
    ...(globals.game?.baseRef ? { upstreamRef: globals.game.baseRef } : {}),
  };
  if (args.has("--sync-merge-policy")) planInput.mergePolicy = yield* fromSync(() => syncMergePolicyArg(args));
  // The plan names the game's conflict rule (`matching.syncMergePolicy`, active steering gate only).
  const game = globals.game;
  if (game && steeringGateActive(game.matching.steeringGate)) planInput.conflictRule = yield* fromSync(() => matchingSyncMergePolicy(game));
  const plan = dependencies.plan;
  const result = plan === undefined ? yield* planBoundarySyncEffect(planInput) : yield* fromPromise(() => plan(planInput));
  const print = dependencies.print;
  if (print === undefined) yield* Console.log(JSON.stringify(result, null, 2));
  else yield* fromSync(() => print(result));
});
