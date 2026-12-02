import type { KernelTraceSessionDetail } from "@codecaine-ai/agent-kernel-viewer-core";
import { Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm, testView } from "@/components/details-rail/_lib/test-props";
import type { Dashboard, RunDetails } from "@/lib/format";
import { AgentsBrowserEvents, AgentsBrowserMessage as M, AgentsBrowserNoDeps, WorkerTraces, workerTraceIdentity } from "./AgentsBrowser";

const dashboard = {
  status: { run: { id: "run-1" } },
  workerStates: [
    { workerStateId: "ws-1", claimId: "c-1", epochId: "e-1", symbol: "fn_a", createdAt: "2026-12-02T10:00:00Z" },
    { workerStateId: "ws-2", claimId: "c-2", epochId: "e-1", symbol: "fn_b", createdAt: "2026-12-02T10:01:00Z" },
  ],
} as unknown as Dashboard;
const runDetails = { runId: "run-1", workerStates: [] } as unknown as RunDetails;
const props = (selectedWorkerStateId = "", details: RunDetails | null = runDetails) => ({
  dashboard,
  form: testForm,
  loadingRunDetails: false,
  runDetails: details,
  view: testView({ harnessId: "h-1" }),
  selectedWorkerStateId,
});
const detail = { events: [], pi_sessions: [], agent_runs: [] } as unknown as KernelTraceSessionDetail;

describe("AgentsBrowser", () => {
  it.effect("story: with no run details it asks for them once", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(AgentsBrowserNoDeps, props("", null));
      const key = Subscription.keyOf("run-details", "needed");
      assert.include(s.subscriptions, key);
      s.subscription(key, M.NeededRunDetails()).emitted(AgentsBrowserEvents.RequestedRunDetails());
    }));

  it.effect("story: a row click asks for the selection; the epoch label asks for its page", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(AgentsBrowserNoDeps, props());
      s.send(M.ClickedAttempt({ workerStateId: "ws-2" })).emitted(AgentsBrowserEvents.SelectedWorkerState({ workerStateId: "ws-2" }));
      s.send(M.ClickedEpochLabel({ epochId: "e-1" })).emitted(AgentsBrowserEvents.RequestedEpoch({ epochId: "e-1" }));
      s.send(M.ChangedOutcomeFilter({ filter: "all" }));
      assert.deepStrictEqual([s.model.outcomeFilter, s.model.page], ["all", 0]);
    }));

  it.effect("story: the selected agent's trace loads through a keyed Subscription", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(AgentsBrowserNoDeps, props("ws-1"));
      const identity = workerTraceIdentity(props("ws-1"));
      assert.deepStrictEqual(identity, { workerStateId: "ws-1", reportLoaded: true, claimId: "c-1", epochId: "e-1", gameId: "melee", harnessId: "h-1", runId: "run-1" });
      const key = Subscription.keyOf("trace", ["ws-1", true, "c-1", "e-1", "melee", "h-1", "run-1"]);
      assert.include(s.subscriptions, key);
      s.subscription(key, M.LoadedTrace({ workerStateId: "ws-1", detail }));
      assert.deepStrictEqual(s.model.trace, { _tag: "Loaded", workerStateId: "ws-1", detail });
    }));

});

it.layer(WorkerTraces.layer)("WorkerTraces", (it) => {
  it.effect("says when the worker state is not loaded, before any fetch", () =>
    Effect.gen(function*() {
      const traces = yield* WorkerTraces;
      const error = yield* Effect.flip(traces.load({ ...workerTraceIdentity(props("ws-404")), reportLoaded: false }));
      assert.strictEqual(error.reason, "Worker state is not loaded.");
    }));
});
