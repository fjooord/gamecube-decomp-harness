import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { DEFAULT_GRAIN_SETTINGS } from "@/lib/styleSettings";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import { StylePage } from "./StylePage";

describe("StylePage", () => {
  it.effect("scene: Reset and the grain toggle ask the App for new style settings", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(StylePage, testPageProps());
      s.expect(HtmlLocator.role("heading", { name: "Style" })).toExist()
        .click(HtmlLocator.role("button", { name: "Reset" }))
        .emitted(WorkspacePageEvents.RequestedGrainSettings({ patch: DEFAULT_GRAIN_SETTINGS }))
        .click(HtmlLocator.role("checkbox", { name: "Enable grain" }))
        .emitted(WorkspacePageEvents.RequestedGrainSettings({ patch: { enabled: !DEFAULT_GRAIN_SETTINGS.enabled } }));
    }));
});
