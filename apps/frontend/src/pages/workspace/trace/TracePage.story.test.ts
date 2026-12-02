import { Component, Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import type { KernelTraceSessionDetail, KernelTraceSessionSummary } from "@codecaine-ai/agent-kernel-viewer-core";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { LoadTraceDetail, LoadTraceSessions, ReplaceTraceUrl, TracePageMessage as M, TracePageNoDeps } from "./TracePage.ts";

const trace = (id: string, status: string) =>
  ({ id, status, containerId: `container-${id}`, metadata: { gameId: "melee", sessionId: `session-${id}` } }) as unknown as KernelTraceSessionSummary;
const detail = { events: [], pi_sessions: [], agent_runs: [] } as unknown as KernelTraceSessionDetail;
const gameKey = Subscription.keyOf("game", "melee");

describe("TracePage", () => {
  it.effect("story: the game's traces load, then the selected one's detail", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(TracePageNoDeps, testPageProps());
      s.subscription(gameKey, M.ChangedGame({ gameId: "melee" })).expectExact(LoadTraceSessions);
      assert.deepStrictEqual(s.pending[0]?.command.args, { gameId: "melee" });
      s.resolve(LoadTraceSessions, M.SucceededLoadTraceSessions({ sessions: [trace("a", "completed")], selectedId: "a" }));
      s.expectExact(LoadTraceDetail).resolve(LoadTraceDetail, M.SucceededLoadTraceDetail({ detail }));
      assert.strictEqual(s.model.detail, detail);
      assert.strictEqual(s.model.loading, false);
    }));

  it.effect("story: a pick writes the URL and loads that trace; a failure shows its text", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(TracePageNoDeps, testPageProps());
      s.subscription(gameKey, M.ChangedGame({ gameId: "melee" }))
        .resolve(LoadTraceSessions, M.SucceededLoadTraceSessions({ sessions: [], selectedId: null }));
      assert.strictEqual(s.model.loading, false);
      s.send(M.ClickedTrace({ id: "b", sessionId: "session-b", containerId: null }));
      assert.deepStrictEqual(s.pending.map((run) => run.command.args), [{ sessionId: "session-b", traceId: "b", containerId: null }, { id: "b" }]);
      s.resolve(ReplaceTraceUrl, Component.noop).resolve(LoadTraceDetail, M.FailedLoadTraceDetail({ error: "ApiError: gone" }));
      assert.deepStrictEqual([s.model.selectedId, s.model.error, s.model.loading], ["b", "ApiError: gone", false]);
    }));
});
