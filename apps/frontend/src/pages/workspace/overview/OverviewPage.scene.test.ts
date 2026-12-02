import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps, testView } from "@/components/details-rail/_lib/test-props";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import { OverviewPage } from "./OverviewPage";

describe("OverviewPage", () => {
  it.effect("scene: the harness links and Refresh ask the App for a route or an action", () =>
    Effect.gen(function*() {
      const props = testPageProps({ view: testView({ recommendedSub: "sync" }) });
      const s = yield* HtmlScene.make(OverviewPage, props);
      s.expect(HtmlLocator.role("heading", { name: "Overview" })).toExist()
        .expect(HtmlLocator.role("button", { name: "Sync" })).toExist()
        .click(HtmlLocator.role("button", { name: "Open Harness" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: { kind: "workspace", section: "harness", harnessSub: "sync", gameId: "melee" } }))
        .click(HtmlLocator.role("button", { name: "Boundary History" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: { kind: "workspace", section: "harness", harnessSub: "artifacts", gameId: "melee" } }))
        .click(HtmlLocator.role("button", { name: "Refresh" }))
        .emitted(WorkspacePageEvents.RequestedAction({ action: "refresh" }));
    }));

  it.effect("scene: Refresh is off while an action is in flight", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(OverviewPage, testPageProps({ busy: true }));
      s.expect(HtmlLocator.role("button", { name: "Refresh" })).toBeDisabled();
    }));
});
