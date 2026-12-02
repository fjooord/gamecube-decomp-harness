import { Subscription } from "@effect/ui";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { KnowledgePageMessage as M, KnowledgePageNoDeps, LoadManifest } from "./KnowledgePage.ts";

describe("KnowledgePage", () => {
  it.effect("scene: without a source export the browser says so and waits for a selection", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(KnowledgePageNoDeps, testPageProps());
      s.subscription(Subscription.keyOf("game", "melee"), M.ChangedGame({ game: "melee" }))
        .resolve(LoadManifest, M.FailedLoadManifest({ error: "Source preview unavailable. Refresh the source export for this game." }))
        .expect(Locator.text("Source snapshot … · KB live")).toExist()
        .expect(HtmlLocator.role("alert")).toHaveText("Source preview unavailable. Refresh the source export for this game.")
        .expect(HtmlLocator.role("button", { name: "Back to previous knowledge record" })).toBeDisabled()
        .expect(HtmlLocator.role("combobox", { name: "File symbols" })).toExist()
        .expect(HtmlLocator.role("status")).toHaveText("Select a function, data target, type, or game concept.")
        .click(HtmlLocator.role("button", { name: "Search knowledge…" }))
        .expect(HtmlLocator.role("button", { name: "Close knowledge browser" })).toExist();
    }));
});
