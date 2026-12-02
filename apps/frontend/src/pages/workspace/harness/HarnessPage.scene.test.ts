import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import type { AppRoute } from "@/routing";
import { HarnessPage } from "./HarnessPage";

const route = (sub: "run" | "sync" | "artifacts"): AppRoute => ({ kind: "workspace", section: "harness", gameId: "melee", harnessSub: sub });

describe("HarnessPage", () => {
  it.effect("scene: the header, the view tabs and the Agents toggle", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(HarnessPage, testPageProps({ route: route("run") }));
      s.expect(HtmlLocator.role("heading", { name: "Harness" })).toExist()
        .expect(HtmlLocator.role("navigation", { name: "Harness views" })).toExist()
        .click(HtmlLocator.role("button", { name: "Sync" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: route("sync") }))
        .click(HtmlLocator.role("button", { name: "Agents" }))
        .expect(HtmlLocator.role("button", { name: "Run" })).toHaveCount(2);
    }));

  it.effect("scene: the Sync view with no sync says so", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(HarnessPage, testPageProps({ route: route("sync") }));
      s.expect(Locator.text("No sync workflow is active.")).toExist()
        .expect(Locator.text("No sync", { exact: true })).toExist();
    }));

  it.effect("scene: the History view with no records", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(HarnessPage, testPageProps({ route: route("artifacts") }));
      s.expect(Locator.text("Epoch and Sync Boundaries")).toExist()
        .expect(Locator.text("No harness boundaries recorded.")).toExist()
        .expect(Locator.text("No epoch checkpoints recorded for the visible run.")).toExist();
    }));
});
