import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { Console, Data, Effect } from "effect";
import { resolveGameEffect } from "../../apps/server/src/core/game-registry/resolver.ts";
import { gameConfigurationRevision } from "../../apps/server/src/core/game-registry/config-revision.ts";
import { openStateEffect } from "../../apps/server/src/core/orchestrator-state/index.ts";
import { getHarnessStateEffect, transitionHarnessStateEffect } from "../../apps/server/src/core/harness-state/state.ts";
import { fromSync, runPromise } from "../../apps/server/src/core/shared/run.ts";

// Re-point harness_state.source.worktree after the repository moved on disk.
// The configuration revision hashes absolute paths, so a stale worktree path makes
// sandbox admission (init-run, prepare-epoch, the Run route) reject the accepted config.

/** The runbook refused: the recorded and resolved worktrees, the head or the harness state disagree. */
class RunbookError extends Data.TaggedError("RunbookError")<{ readonly message: string }> {}

const ROOT = "/Users/Ford/workspace/codebases/harnesses/gamecube-decomp-harness";
const argOf = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const GAME = argOf("--game") ?? "sms";
const REASON = argOf("--reason") ?? "repository moved from ~/Github Repos/Codecaine to ~/workspace/harnesses; re-point the accepted worktree to the resolved game checkout";
const dryRun = process.argv.includes("--dry-run");

const main = Effect.gen(function* () {
  const game = yield* resolveGameEffect({ gameId: GAME, orchestratorRoot: ROOT });
  const config = yield* fromSync(() => gameConfigurationRevision(game));
  const store = yield* openStateEffect(game.stateDir);
  yield* Effect.gen(function* () {
    const state = yield* getHarnessStateEffect(store.db, GAME);
    if (!state) return yield* new RunbookError({ message: `no harness state for ${GAME}` });
    const prior = state.source.worktree;
    const next = game.repoRoot;
    yield* Console.log("before:", { revision: state.identity.revision, worktree: prior, config: state.source.configuration_revision.slice(0, 8), desired: state.execution.desired, workflow: state.execution.workflow, run: state.history.run_id });
    yield* Console.log("resolved checkout:", next, "| config at resolved checkout:", config.slice(0, 8));
    if (prior === next) return yield* Console.log("worktree already current: no change");
    if (existsSync(prior)) {
      const same = yield* fromSync(() => realpathSync(prior) === realpathSync(next));
      if (!same) return yield* new RunbookError({ message: `recorded worktree ${prior} is not the same directory as ${next}; aborting` });
    } else {
      // The old location is gone after a move: accept the resolved checkout only at the accepted head.
      const head = (yield* fromSync(() => execFileSync("git", ["-C", next, "rev-parse", "HEAD"], { encoding: "utf8" }))).trim();
      if (!state.source.head || head !== state.source.head) return yield* new RunbookError({ message: `recorded worktree ${prior} is missing and ${next} is at ${head.slice(0, 8)}, not the accepted head ${state.source.head?.slice(0, 8)}; aborting` });
      yield* Console.log(`recorded worktree is missing; resolved checkout is at the accepted head ${head.slice(0, 8)}`);
    }
    if (state.execution.desired !== "paused" || state.execution.workflow !== "none") return yield* new RunbookError({ message: "harness must be paused with no workflow; aborting" });
    if (config !== state.source.configuration_revision) return yield* new RunbookError({ message: `configuration at the resolved checkout (${config.slice(0, 8)}) differs from the accepted revision; aborting` });
    if (dryRun) return yield* Console.log("dry run: no change");
    const result = yield* transitionHarnessStateEffect(store.db, {
      gameId: GAME,
      expectedRevision: state.identity.revision,
      commandId: `operator-worktree-relocation:${next}`,
      patch: { source: { worktree: next } },
      boundary: {
        eventId: `operator-worktree-relocation:${next}`,
        kind: "operator",
        outcome: "worktree_relocated",
        runId: state.history.run_id ?? null,
        epochId: state.history.epoch_id ?? null,
        evidence: { reason: REASON, worktree_prior: prior, worktree_accepted: next, configuration_revision: config },
      },
    });
    yield* Console.log("after:", { revision: result.identity.revision, worktree: result.source.worktree, config: result.source.configuration_revision.slice(0, 8), readiness: result.readiness, desired: result.execution.desired });
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
