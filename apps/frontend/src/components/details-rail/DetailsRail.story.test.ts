import { Component } from "@effect/ui";
import { HtmlCommand } from "@effect/ui/html";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { DetailsRailEvents } from "@/pages/workspace/_lib/page";
import { testRailProps, testView } from "./_lib/test-props";
import { DetailsRail, DetailsRailMessage as M, ReadRailStart, WriteActivityOpen } from "./DetailsRail.ts";

const onSync = testRailProps({ route: { kind: "workspace", section: "harness", gameId: "melee", harnessSub: "sync" } });
const runRoute = { kind: "workspace" as const, section: "harness" as const, gameId: "melee", harnessSub: "run" as const };

describe("DetailsRail", () => {
  it.effect("story: ?details=run opens the rail on Run > Config, moving to the Run tab", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DetailsRail, onSync);
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: "config", activityOpen: null }));
      s.emitted(DetailsRailEvents.RequestedCollapsed({ collapsed: false }), DetailsRailEvents.RequestedNavigate({ route: runRoute }));
      assert.strictEqual(s.model.runSubTab, "config");
      assert.strictEqual(s.model.activityOpen, false);
    }));

  it.effect("story: the saved Activity disclosure comes back, and a click toggles and saves it", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DetailsRail, onSync);
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: true }));
      assert.strictEqual(s.model.activityOpen, true);
      s.send(M.ClickedActivity()).expectExact(WriteActivityOpen);
      assert.deepStrictEqual(s.pending[0]?.command.args, { open: false });
      s.resolve(WriteActivityOpen, Component.noop);
      assert.strictEqual(s.model.activityOpen, false);
    }));

  it.effect("story: a logs request opens the rail and scrolls to the open Activity section", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DetailsRail, onSync);
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: null }));
      s.send(M.ReceivedTabRequest({ tab: "logs" }));
      s.emitted(DetailsRailEvents.RequestedCollapsed({ collapsed: false }));
      assert.strictEqual(s.model.activityOpen, true);
      s.resolve(WriteActivityOpen, Component.noop);
      s.resolve(HtmlCommand.ScrollIntoView, { found: true });
    }));

  it.effect("story: moving to another workflow tab resets its subtab; a subtab click and the frame controls ask the App", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DetailsRail, onSync);
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: null }));
      s.send(M.ClickedSubTab({ workflow: "sync", subTab: "actions" }));
      assert.strictEqual(s.model.syncSubTab, "actions");
      // The same tab again (the Subscription restarting) keeps the choice.
      s.send(M.ChangedWorkflowTab({ tab: "sync" }));
      assert.strictEqual(s.model.syncSubTab, "actions");
      s.send(M.ChangedWorkflowTab({ tab: "run" })).send(M.ChangedWorkflowTab({ tab: "sync" }));
      assert.strictEqual(s.model.syncSubTab, "config");

      s.send(M.ClickedWorkflowTab({ tab: "run" })).emitted(DetailsRailEvents.RequestedNavigate({ route: runRoute }));
      s.send(M.ClickedHide()).emitted(DetailsRailEvents.RequestedCollapsed({ collapsed: true }));
      s.send(M.PressedResizeHandle()).emitted(DetailsRailEvents.StartedResize());
      s.send(M.DraggedResizeHandle({ width: 420 })).emitted(DetailsRailEvents.RequestedWidth({ width: 420 }));
      s.send(M.ReleasedResizeHandle()).emitted(DetailsRailEvents.EndedResize());
      s.send(M.ClickedAction({ action: "refresh" })).emitted(DetailsRailEvents.RequestedAction({ action: "refresh" }));
    }));

  it.effect("story: a key on a subtab selects the next one and focuses it", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(DetailsRail, testRailProps({ route: runRoute, view: testView() }));
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: null }));
      s.send(M.PressedSubTabKey({ workflow: "run", subTab: "actions" }));
      assert.strictEqual(s.model.runSubTab, "actions");
      s.resolve(HtmlCommand.Focus, { found: true });
    }));
});
