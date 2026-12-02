import { Subscription } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm, testView } from "../_lib/test-props";
import { ApplyDesiredWorkers, LoadRunConfiguration, RunSetup, RunSetupEvents, RunSetupMessage as M, SaveRunConfiguration } from "./RunSetup.ts";

const props = { form: testForm, view: testView() };

describe("RunSetup", () => {
  it.effect("story: Apply Worker Count posts the form's count and says what the run will do", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(RunSetup, props);
      s.subscription(Subscription.keyOf("runSource", ["", false]), M.ChangedRunSource({ gameId: "melee", editable: false }));
      s.send(M.ClickedApply()).expectExact(ApplyDesiredWorkers);
      assert.deepStrictEqual(s.pending[0]?.command.args, { body: { workers: 1 } });
      s.resolve(ApplyDesiredWorkers, M.SucceededApplyDesiredWorkers({ previous: 1, desired: 12 }));
      assert.strictEqual(s.model.message, "Workers 1 → 12. The run applies it within seconds.");
      s.send(M.ClickedApply()).resolve(ApplyDesiredWorkers, M.FailedApplyDesiredWorkers({ message: "run is not active" }));
      assert.strictEqual(s.model.message, "run is not active");
    }));

  it.effect("story: prepared editing loads the saved revision, and a save sends it and keeps the new one", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(RunSetup, props);
      s.subscription(Subscription.keyOf("runSource", ["", false]), M.ChangedRunSource({ gameId: "melee", editable: true }));
      s.expectExact(LoadRunConfiguration).resolve(LoadRunConfiguration, M.SucceededLoadRunConfiguration({ revision: 4 }));
      assert.strictEqual(s.model.revision, 4);
      s.send(M.ClickedSave()).expectExact(SaveRunConfiguration);
      const body = s.pending[0]?.command.args as { body: { expectedRevision: number; settings: { desired_workers: number } } };
      assert.strictEqual(body.body.expectedRevision, 4);
      assert.strictEqual(body.body.settings.desired_workers, 1);
      s.resolve(SaveRunConfiguration, M.SucceededSaveRunConfiguration({ revision: 5 }));
      assert.deepStrictEqual(s.model, { revision: 5, message: "Settings saved. Run remains paused." });
    }));

  it.effect("story: a field change asks for the form change", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(RunSetup, props);
      s.send(M.ChangedWorkers({ value: "12" })).emitted(RunSetupEvents.RequestedForm({ patch: { maxWorkers: 12 } }));
      s.send(M.ChangedTimeout({ value: "5" })).emitted(RunSetupEvents.RequestedForm({ patch: { agentTimeoutSeconds: 300 } }));
      s.send(M.ChangedModel({ value: "gpt-6.1-sol" })).emitted(RunSetupEvents.RequestedForm({ patch: { model: "gpt-6.1-sol" } }));
    }));
});
