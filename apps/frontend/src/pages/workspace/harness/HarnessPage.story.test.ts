import { Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps, testView } from "@/components/details-rail/_lib/test-props";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import type { HarnessStateViewModel } from "@/pages/workspace/_lib/types";
import type { AppRoute } from "@/routing";
import { HarnessPage, HarnessPageMessage as M, lastKnownSyncStage } from "./HarnessPage";

const harnessRoute = (extra: Partial<Extract<AppRoute, { kind: "workspace" }>> = {}): AppRoute => ({
  kind: "workspace",
  section: "harness",
  gameId: "melee",
  harnessSub: "run",
  ...extra,
});

const routeKey = (kind: string, id: string, sub: string) => Subscription.keyOf("route", [kind, id, sub]);

describe("HarnessPage", () => {
  it.effect("story: the Agents button toggles the browser, and a view tab asks for its route", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(HarnessPage, testPageProps({ route: harnessRoute() }));
      assert.isFalse(s.model.agentsOpen);
      s.send(M.ClickedAgentsToggle());
      assert.isTrue(s.model.agentsOpen);
      s.send(M.ClickedHarnessView({ sub: "artifacts" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: harnessRoute({ harnessSub: "artifacts" }) }));
    }));

  it.effect("story: a route to an attempt opens the browser on it; another route closes it", () =>
    Effect.gen(function*() {
      const route = harnessRoute({ harnessDetail: { kind: "attempt", id: "ws-1" } });
      const s = yield* Story.make(HarnessPage, testPageProps({ route }));
      assert.deepStrictEqual([s.model.agentsOpen, s.model.selectedAgentId], [true, "ws-1"]);
      assert.include(s.subscriptions, routeKey("attempt", "ws-1", "run"));
      s.subscription(routeKey("attempt", "ws-1", "run"), M.ChangedHarnessRoute({ attemptId: null }));
      assert.deepStrictEqual([s.model.agentsOpen, s.model.selectedAgentId], [false, "ws-1"]);
    }));

  it.effect("story: a row in the work tables opens its agent; a tab asks the App for the work mode", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(HarnessPage, testPageProps({ route: harnessRoute() }));
      s.send(M.SelectedAgentTables({ workerStateId: "ws-9" }));
      assert.deepStrictEqual([s.model.agentsOpen, s.model.selectedAgentId], [true, "ws-9"]);
      s.send(M.RequestedWorkModeTables({ mode: "epoch" })).emitted(WorkspacePageEvents.RequestedWorkMode({ mode: "epoch" }));
      s.send(M.RequestedEpochAgents({ epochId: "e-2" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: harnessRoute({ harnessDetail: { kind: "epoch", id: "e-2" } }) }));
    }));

  it.effect("story: an epoch outside the loaded window asks for the run details once", () =>
    Effect.gen(function*() {
      const route = harnessRoute({ harnessDetail: { kind: "epoch", id: "e-7" } });
      const s = yield* Story.make(HarnessPage, testPageProps({ route }));
      const key = Subscription.keyOf("epoch-run-details", "e-7");
      assert.include(s.subscriptions, key);
      s.subscription(key, M.NeededEpochRunDetails({ epochId: "e-7" })).emitted(WorkspacePageEvents.RequestedRunDetails());
      assert.strictEqual(s.model.epochLoadAttemptedFor, "e-7");
      assert.notInclude(s.subscriptions, key);
    }));

  it.effect("story: review and action clicks become page events", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(HarnessPage, testPageProps({ route: harnessRoute({ harnessSub: "review" }) }));
      s.send(M.ClickedReviewState({ branch: "b1", subState: "fixing" }))
        .emitted(WorkspacePageEvents.RequestedReviewState({ branch: "b1", subState: "fixing" }))
        .send(M.ClickedDashboardAction({ action: "syncPublish" }))
        .emitted(WorkspacePageEvents.RequestedAction({ action: "syncPublish" }))
        .send(M.ClickedSyncStage({ stage: "validating" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: harnessRoute({ harnessSub: "sync", harnessDetail: { kind: "stage", id: "validating" } }) }));
    }));

  it("keeps the last sync stage while the status maps to none", () => {
    const sync = (status: string, workflowId = "sync-1") => ({ harnessState: { sync: { status, workflow_id: workflowId } } as unknown as HarnessStateViewModel });
    const model = { agentsOpen: false, selectedAgentId: "", lastSync: { workflowId: "sync-1", stage: "validating" as const }, epochLoadAttemptedFor: "" };
    const props = (status: string, workflowId?: string) => testPageProps({ view: testView(sync(status, workflowId)) });
    assert.strictEqual(lastKnownSyncStage(props("reconciling"), model, "requested"), "reconciling");
    assert.strictEqual(lastKnownSyncStage(props("blocked"), model, "requested"), "validating");
    assert.strictEqual(lastKnownSyncStage(props("blocked", "sync-2"), model, "requested"), "requested");
  });
});
