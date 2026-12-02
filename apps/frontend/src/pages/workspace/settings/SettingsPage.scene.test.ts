import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { WorkspacePageEvents } from "@/pages/workspace/_lib/page";
import { SettingsPage } from "./SettingsPage";

describe("SettingsPage", () => {
  it.effect("scene: custom paths and the Standards link ask the App for a form change and a route", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(SettingsPage, testPageProps());
      s.expect(HtmlLocator.role("heading", { name: "Settings" })).toExist()
        .expect(HtmlLocator.role("textbox", { name: "Repo root" })).toBeDisabled()
        .click(HtmlLocator.role("checkbox", { name: "Use custom paths" }))
        .emitted(WorkspacePageEvents.RequestedForm({ patch: { usePathOverrides: true } }))
        .click(HtmlLocator.role("button", { name: "Standards" }))
        .emitted(WorkspacePageEvents.RequestedNavigate({ route: { kind: "workspace", section: "standards", gameId: "melee" } }));
    }));
});
