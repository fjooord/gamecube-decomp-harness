import type { ResolvedGame } from "@server/core/game-registry/resolver.js";
import type { StateStore } from "@server/core/orchestrator-state";
import { latestCleanSteeringBackfillRun } from "@server/core/harness-runtime/run-state/steering.js";
import { steeringGateEnforced } from "@server/core/tools/steering-gate.js";
import { Data, Effect } from "effect";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";

/** The enforce-mode preflight refused the run. */
export class SteeringPreflightRefused extends Data.TaggedError("SteeringPreflightRefused")<{ readonly message: string }> {}

/** Command an operator runs before the first enforced run; quoted in the preflight refusal. */
export function steeringBackfillCommand(gameId: string): string {
  return `bun run server:job -- steering-gate --game ${gameId} --repo <integration checkout> --base <upstream ref> --record --apply `
    + "(or, sharded: --from-reports '<check reports>' --apply, commit, re-run the shards, then --from-reports '<check reports>' --record)";
}

export type GitAncestorCheck = (repoRoot: string, ancestor: string, descendant: string) => boolean;

/** `git merge-base --is-ancestor`: exit 0 is yes; anything else (no, unknown rev, no repo) is no. */
export const gitIsAncestor: GitAncestorCheck = (repoRoot, ancestor, descendant) =>
  Bun.spawnSync(["git", "-C", repoRoot, "merge-base", "--is-ancestor", ancestor, descendant], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

/**
 * Enforce-mode run preflight (plan 3.5). A game whose `matching.steeringGate`
 * is `enforce` may only start or resume a run once a clean full steering
 * backfill exists whose baseline is an ancestor of the integration head.
 * Clean backfills may retain `unverified_match` functions: their code stays
 * claimable until a new attempt passes the enforced gate. The job owns the
 * clean verdict, including attempt-level failures; preflight does not require
 * every historical function to be certified. Every new banked change still
 * needs certification. Off and shadow games return immediately.
 */
export interface SteeringGatePreflightInput {
  game?: Pick<ResolvedGame, "gameId" | "matching"> | null;
  gameId?: string | null;
  /** Integration checkout; its HEAD is the integration head unless `integrationHead` is given. */
  repoRoot: string;
  integrationHead?: string;
  command: string;
  isAncestor?: GitAncestorCheck;
}

export const assertSteeringGatePreflightEffect = Effect.fn("assertSteeringGatePreflight")(function* (
  store: StateStore,
  input: SteeringGatePreflightInput,
): Effect.fn.Return<void, SteeringPreflightRefused | Rejected> {
  if (!steeringGateEnforced(input.game?.matching?.steeringGate)) return;
  const gameId = input.game?.gameId ?? input.gameId ?? "";
  const head = input.integrationHead ?? "HEAD";
  // harness-runtime (a later slice) is not ported yet.
  const backfill = yield* fromSync(() => latestCleanSteeringBackfillRun(store, gameId));
  const fix = `Run the steering backfill on the integration checkout first: ${steeringBackfillCommand(gameId)}`;
  if (!backfill) {
    return yield* new SteeringPreflightRefused({ message: `Steering gate is enforce for ${gameId}; refusing to run ${input.command}: no clean steering backfill run is recorded. ${fix}` });
  }
  const isAncestor = input.isAncestor ?? gitIsAncestor;
  const ancestor = yield* fromSync(() => isAncestor(input.repoRoot, backfill.baselineRev, head));
  if (!ancestor) {
    return yield* new SteeringPreflightRefused({
      message: `Steering gate is enforce for ${gameId}; refusing to run ${input.command}: the latest clean steering backfill (${backfill.baselineRev}) is not an ancestor of the integration head ${head} in ${input.repoRoot}. ${fix}`,
    });
  }
});

export function assertSteeringGatePreflight(store: StateStore, input: SteeringGatePreflightInput): void {
  runSync(assertSteeringGatePreflightEffect(store, input));
}
