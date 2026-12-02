import { Subscription } from "@effect/ui";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { LoadTraceSessions, TracePageMessage as M, TracePageNoDeps } from "./TracePage.ts";

const gameKey = Subscription.keyOf("game", "melee");

describe("TracePage", () => {
  it.effect("scene: the trace list, with the empty note once loaded", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(TracePageNoDeps, testPageProps());
      s.expect(HtmlLocator.role("status")).toHaveText("Loading kernel trace...")
        .subscription(gameKey, M.ChangedGame({ gameId: "melee" }))
        .resolve(LoadTraceSessions, M.SucceededLoadTraceSessions({ sessions: [], selectedId: null }))
        .expect(HtmlLocator.role("heading", { name: "Game Traces" })).toExist()
        .expect(Locator.text("No kernel traces recorded for this game.")).toExist()
        .expect(Locator.text("Select a trace.")).toExist();
    }));
});
