import { assertSandboxAdmissionEffect } from "@server/core/harness-state/sandbox-admission.js";
import { assertSteeringGatePreflightEffect } from "@server/core/validation/steering/steering-preflight.js";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadKnowledgeBoardSnapshot, resourceGraphDbPath } from "@server/core/knowledge";
import { createRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { steeringCompletionHolds } from "@server/core/harness-runtime/phases/pr/checkpoint/completion-index.js";
import { singleChangeUnverifiedKeys } from "@server/core/harness-runtime/run-state/steering-explain.js";
import { openStateEffect, recordDashboardArtifactEffect } from "@server/core/orchestrator-state";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Console, Effect } from "effect";
import { numberArg, gameMetadata, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { gameOrdering } from "@server/core/tools/ordering.js";
import { boardReadinessOptions } from "../scheduler/readiness.js";
import { readinessForAdmissionEffect } from "../scheduler/tick.js";

/** Creates the Run record for this game and writes its initial board snapshot. */
export async function initRun(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(initRunEffect(globals, args));
}

export const initRunEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.acquireUseRelease(openStateEffect(globals.stateDir), (store) => Effect.gen(function* () {
    const gameScope = {
      ...(globals.game ? { game: globals.game } : {}),
      ...(globals.gameId === undefined ? {} : { gameId: globals.gameId }),
    };
    if (!globals.dryRunAgents) {
      yield* assertSandboxAdmissionEffect(store, {
        ...gameScope,
        ...(globals.sandboxProfile === undefined ? {} : { profile: globals.sandboxProfile }),
      });
    }
    yield* assertSteeringGatePreflightEffect(store, { ...gameScope, repoRoot: globals.repoRoot, command: "init-run" });
    const goalKind = stringArg(args, "--goal-kind", "matched_code_percent");
    const goalValue = numberArg(args, "--goal-value", globals.game?.dashboard.goalValue ?? 70);
    const desiredWorkers = numberArg(args, "--desired-workers", 12);
    const epochTargetCap = args.has("--epoch-target-cap")
      ? Math.max(0, Math.floor(numberArg(args, "--epoch-target-cap", 0)))
      : null;
    const graphDbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
    const game = gameMetadata(globals, { graphDbPath });
    const configurationSnapshot = {
      agent_timeout_seconds: globals.agentTimeoutSeconds ?? globals.game?.dashboard.agentTimeoutSeconds ?? 1800,
      desired_workers: desiredWorkers,
      dry_run_agents: globals.dryRunAgents,
      epoch_configure_command: stringArg(args, "--epoch-configure-command", "").trim(),
      epoch_target_cap: epochTargetCap,
      goal_kind: goalKind,
      goal_value: goalValue,
      model: globals.model,
      provider: globals.provider,
      sandbox_profile: globals.sandboxProfile ?? globals.game?.sandbox?.default_profile ?? "",
      thinking_level: globals.thinkingLevel,
      worker_configure_command: stringArg(args, "--worker-configure-command", "").trim(),
      // The integration gate fails closed on an unresolvable descriptor only for runs started in enforce.
      // Games without an ordering block (Melee) keep today's snapshot and policy revision.
      ...runOrderingSnapshot(globals),
    };
    const commandId = stringArg(args, "--command-id", "");
    const run = yield* createRunEffect(store, goalKind, goalValue, desiredWorkers, game, {
      ...(commandId ? { commandId } : {}),
      configurationSnapshot,
      requireReady: true,
    });
    // Same class readiness as the first admission, so the initial board's counts agree with it.
    const readiness = boardReadinessOptions(yield* readinessForAdmissionEffect({ globals, store, runId: run.id, rev: run.headRevision ?? undefined }));
    const repoRoot = run.game?.repoRoot ?? globals.repoRoot;
    // Steering-gated games: the baseline withholds every hold at the revision it measures (active rows plus
    // rollbacks not certified there), and records that revision so readers never judge it at a later head.
    // A state read failure fails here: init fails closed rather than writing raw credit.
    const gameId = globals.game?.gameId ?? globals.gameId;
    const holds = yield* fromSync(() => steeringCompletionHolds(store, { gameId: gameId ?? null, steeringGate: globals.game?.matching?.steeringGate ?? null }, repoRoot));
    const measuredRevision = holds ? checkoutHead(repoRoot) : null;
    const unverified = holds?.at(measuredRevision);
    const unverifiedSingleChange = unverified && unverified.size > 0 && gameId
      ? yield* fromSync(() => singleChangeUnverifiedKeys(store, gameId))
      : undefined;
    const board = yield* fromSync(() => loadKnowledgeBoardSnapshot(repoRoot, {
      graphDbPath,
      ...(globals.game ? { validation: globals.game.validation } : {}),
      ...(unverified && unverified.size > 0 ? { unverified } : {}),
      ...(unverifiedSingleChange ? { unverifiedSingleChange } : {}),
      ...(readiness ? { readiness } : {}),
    }));
    // Games without an active gate (Melee) keep today's snapshot shape.
    const snapshot = holds ? { ...board, measuredRevision } : board;
    const schedulableSources = new Set(snapshot.candidates.map((candidate) => candidate.sourcePath).filter(Boolean)).size;

    yield* fromPromise(() => mkdir(resolve(globals.stateDir, "runs", run.id, "snapshots"), { recursive: true }));
    yield* fromPromise(() => writeFile(resolve(globals.stateDir, "runs", run.id, "snapshots", "initial_board.json"), JSON.stringify(snapshot, null, 2)));
    yield* recordDashboardArtifactEffect(store, {
      runId: run.id,
      gameId: game?.gameId ?? globals.gameId ?? null,
      artifactType: "board_snapshot",
      artifactKey: "initial",
      sourcePath: snapshot.reportPath,
      sourceLabel: "initial_board",
      payload: snapshot as unknown as Record<string, unknown>,
      createdAt: snapshot.generatedAt,
    });
    yield* Console.log(
      JSON.stringify(
        {
          run,
          game: game ?? null,
          targetCount: snapshot.candidates.length,
          schedulableSources,
          stateDir: globals.stateDir,
          graphDbPath,
          measures: snapshot.measures,
        },
        null,
        2,
      ),
    );
  }), (store) => Effect.sync(() => store.db.close()));

/** The checkout's full HEAD sha, or null when git cannot tell (then no rollback hold is cleared for the board). */
function checkoutHead(repoRoot: string): string | null {
  try {
    const result = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "--verify", "HEAD^{commit}"], { stdout: "pipe", stderr: "ignore" });
    const head = result.exitCode === 0 ? result.stdout.toString().trim() : "";
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

/** `configuration_snapshot.ordering_mode` for games with an ordering block; nothing otherwise. */
export function runOrderingSnapshot(globals: { game?: GlobalArgs["game"] | undefined }): { ordering_mode?: string } {
  const ordering = gameOrdering(globals.game);
  return ordering ? { ordering_mode: ordering.mode } : {};
}
