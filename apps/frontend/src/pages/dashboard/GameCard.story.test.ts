import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { GameSummary } from "@/lib/api-types";
import type { HarnessStateReadModel } from "@/pages/workspace/_lib/types";
import { FetchHarness, GameCardEvents, GameCardMessage, GameCardNoDeps } from "./GameCard";

const game: GameSummary = {
  id: "melee", displayName: "Super Smash Bros. Melee", kind: "doldecomp-melee", repoRoot: "/r", stateDir: "/s", graphDbPath: "/g",
  processName: "melee-live", baseRef: "origin/master", descriptorPath: "/d", repoRootExists: true, stateDirExists: true, graphDbExists: true,
};
const harness = {
  identity: { harness_id: "h-1", game_id: "melee", revision: 1 },
  source: { head: "424ed7c1b4d0", worktree: "/w", upstream_revision: null, configuration_revision: "c" },
  execution: { desired: "paused", workflow: "none", status: "idle", blockers: [] },
  readiness: { build: "ready", sources: "ready", sandbox: "ready", evidence: "ready" },
} as unknown as HarnessStateReadModel;

describe("GameCard", () => {
  it.effect("story: loads the harness, shows its status, refetches on each tick, and asks to open the game", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(GameCardNoDeps, { game });
      assert.strictEqual(s.model.status, "Loading state…");
      s.expectExact(FetchHarness);
      assert.deepStrictEqual(s.pending[0]?.command.args, { gameId: "melee" });
      s.resolve(FetchHarness, GameCardMessage.SucceededFetchHarness({ harness }));
      assert.strictEqual(s.model.status, "idle");
      s.send(GameCardMessage.Ticked()).expectExact(FetchHarness);
      s.resolve(FetchHarness, GameCardMessage.FailedFetchHarness({ reason: "Harness is not initialized" }));
      assert.strictEqual(s.model.harness, null);
      assert.strictEqual(s.model.status, "Harness is not initialized");
      s.send(GameCardMessage.ClickedOpen()).emitted(GameCardEvents.RequestedOpen());
    }));
});
