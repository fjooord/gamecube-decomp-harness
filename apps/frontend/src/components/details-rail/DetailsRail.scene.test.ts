import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { DetailsRailEvents } from "@/pages/workspace/_lib/page";
import { testRailProps } from "./_lib/test-props";
import { DetailsRail, DetailsRailMessage as M, ReadRailStart, TrackRailResize } from "./DetailsRail.ts";

const runRoute = { kind: "workspace" as const, section: "harness" as const, gameId: "melee", harnessSub: "run" as const };

describe("DetailsRail", () => {
  it.effect("scene: the open rail shows Now, the workflow tabs and the Run config, as the React rail did", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(DetailsRail, testRailProps({ route: runRoute }));
      s.expectMount(TrackRailResize())
        .resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: null }))
        .expect(HtmlLocator.role("heading", { name: "Details" })).toExist()
        .expect(HtmlLocator.role("button", { name: "Hide" })).toHaveAttribute("aria-expanded", "true")
        .expect(Locator.text("Idle. Nothing is running right now.")).toExist()
        .expect(HtmlLocator.role("tablist", { name: "Harness workflow" })).toExist()
        .expect(HtmlLocator.role("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true")
        .expect(HtmlLocator.role("tablist", { name: "run details" })).toExist()
        .expect(HtmlLocator.role("tab", { name: "Config" })).toHaveAttribute("aria-selected", "true")
        .expect(HtmlLocator.role("button", { name: "Activity" })).toHaveAttribute("aria-expanded", "false");
    }));

  it.effect("scene: the collapsed rail shows only Show, which asks the App to open it", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(DetailsRail, testRailProps({ collapsed: true, route: runRoute }));
      s.resolve(ReadRailStart, M.CompletedReadRailStart({ requested: null, activityOpen: null }))
        .expect(HtmlLocator.role("heading", { name: "Details" })).toBeAbsent()
        .click(HtmlLocator.role("button", { name: "Show" }))
        .emitted(DetailsRailEvents.RequestedCollapsed({ collapsed: false }));
    }));
});
