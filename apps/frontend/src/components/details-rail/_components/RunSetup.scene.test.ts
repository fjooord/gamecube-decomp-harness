import { Subscription } from "@effect/ui";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm, testView } from "../_lib/test-props";
import { ApplyDesiredWorkers, RunSetup, RunSetupEvents, RunSetupMessage as M } from "./RunSetup.ts";

describe("RunSetup", () => {
  it.effect("scene: on a paused run the worker count applies live, and the status line says the outcome", () =>
    Effect.gen(function*() {
      const view = testView({ runStatus: "paused", harnessState: { game_id: "melee" } as never });
      const s = yield* HtmlScene.make(RunSetup, { form: testForm, view });
      s.subscription(Subscription.keyOf("runSource", ["melee", false]), M.ChangedRunSource({ gameId: "melee", editable: false }))
        .expect(HtmlLocator.role("button", { name: "Save Worker Settings" })).toBeAbsent()
        .change(HtmlLocator.role("combobox", { name: "Num workers" }), "12")
        .emitted(RunSetupEvents.RequestedForm({ patch: { maxWorkers: 12 } }))
        .click(HtmlLocator.role("button", { name: "Apply Worker Count" }))
        .resolve(ApplyDesiredWorkers, M.SucceededApplyDesiredWorkers({ previous: 1, desired: 12 }))
        .expect(HtmlLocator.role("status")).toHaveText("Workers 1 → 12. The run applies it within seconds.")
        .expect(HtmlLocator.role("combobox", { name: "Sandbox" })).toExist()
        .expect(HtmlLocator.role("spinbutton", { name: "Timeout (min)" })).toExist();
    }));
});
