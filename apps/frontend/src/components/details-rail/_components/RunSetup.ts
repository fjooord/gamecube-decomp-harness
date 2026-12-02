/**
 * The rail's Run > Config subtab: the worker settings of the run form. On a
 * prepared, paused run it saves them to the run (POST /api/run/configuration,
 * guarded by the saved revision); on a ready, active or paused run it applies
 * the worker count alone (POST /api/run/desired-workers).
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";
import { RUN_MODEL_OPTIONS } from "@/components/app/_lib/runSettings";
import { Field, SelectField } from "@/components/primitives";
import { FormPatchValue, HarnessViewValue, JsonObjectValue } from "@/domain/values";
import { ApiError, fetchJsonEffect } from "@/lib/api";
import { FormState } from "@/lib/api-types";
import { type JsonObject } from "@/lib/format";
import { fromPromise, Rejected } from "@/lib/run";
import { workerTimeoutMinutes, workerTimeoutSecondsFromMinutes } from "@/lib/workerConfig";
import { schedulingForWorkers, workerCountChoices } from "@/pages/workspace/_lib/model";
import type { HarnessView } from "@/pages/workspace/_lib/types";
import { ConfigCard, twoColumnConfigFieldClass } from "./config-card";

const providerOptions = ["codex-lb"];
const sandboxProfileOptions = [
  { label: "2 cores", value: "2-core" },
  { label: "4 cores", value: "4-core" },
];
const thinkingOptions = ["low", "medium", "high", "xhigh", "max"];

const RunSetupProps = Schema.Struct({ form: FormState, view: HarnessViewValue });

const RunSetupModel = Schema.Struct({
  /** The saved settings revision a save must match; null until loaded. */
  revision: Schema.NullOr(Schema.Number),
  /** The status line under the buttons. */
  message: Schema.String,
});

export const RunSetupMessage = UiSchema.TaggedEnum({
  ChangedRunSource: { gameId: Schema.String, editable: Schema.Boolean },
  SucceededLoadRunConfiguration: { revision: Schema.NullOr(Schema.Number) },
  FailedLoadRunConfiguration: {},
  ClickedSave: {},
  SucceededSaveRunConfiguration: { revision: Schema.Number },
  FailedSaveRunConfiguration: { message: Schema.String },
  ClickedApply: {},
  SucceededApplyDesiredWorkers: { previous: Schema.Number, desired: Schema.Number },
  FailedApplyDesiredWorkers: { message: Schema.String },
  ChangedWorkers: { value: Schema.String },
  ChangedTimeout: { value: Schema.String },
  ChangedSandbox: { value: Schema.String },
  ChangedProvider: { value: Schema.String },
  ChangedModel: { value: Schema.String },
  ChangedThinking: { value: Schema.String },
});

export const RunSetupEvents = UiSchema.TaggedEnum({ RequestedForm: { patch: FormPatchValue } });

/** The text of a failed request, as the React form showed it. */
const failureText = (error: ApiError | Rejected): string =>
  error._tag === "ApiError" ? error.message : error.cause instanceof Error ? error.cause.message : String(error.cause);

const postJsonEffect = <T>(url: string, body: JsonObject) =>
  fetchJsonEffect<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export class LoadRunConfiguration extends Command.Service<LoadRunConfiguration>()("run-setup/LoadRunConfiguration", {
  args: { gameId: Schema.String },
  success: RunSetupMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ gameId }) =>
      fromPromise(() => fetch(`/api/run/configuration?gameId=${encodeURIComponent(gameId)}`).then((response) => response.json() as Promise<JsonObject>)).pipe(
        Effect.match({
          onSuccess: (data) => {
            const revision = (data.run as { revision?: unknown } | undefined)?.revision;
            return RunSetupMessage.SucceededLoadRunConfiguration({ revision: typeof revision === "number" ? revision : null });
          },
          onFailure: () => RunSetupMessage.FailedLoadRunConfiguration(),
        }),
      );
  }));
}

export class SaveRunConfiguration extends Command.Service<SaveRunConfiguration>()("run-setup/SaveRunConfiguration", {
  args: { body: JsonObjectValue },
  success: RunSetupMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ body }) =>
      postJsonEffect<{ run: { revision: number } }>("/api/run/configuration", body).pipe(
        Effect.match({
          onSuccess: (data) => RunSetupMessage.SucceededSaveRunConfiguration({ revision: data.run.revision }),
          onFailure: (error) => RunSetupMessage.FailedSaveRunConfiguration({ message: failureText(error) }),
        }),
      );
  }));
}

export class ApplyDesiredWorkers extends Command.Service<ApplyDesiredWorkers>()("run-setup/ApplyDesiredWorkers", {
  args: { body: JsonObjectValue },
  success: RunSetupMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ body }) =>
      postJsonEffect<{ previousDesiredWorkers: number; desiredWorkers: number }>("/api/run/desired-workers", body).pipe(
        Effect.match({
          onSuccess: (data) => RunSetupMessage.SucceededApplyDesiredWorkers({ previous: data.previousDesiredWorkers, desired: data.desiredWorkers }),
          onFailure: (error) => RunSetupMessage.FailedApplyDesiredWorkers({ message: failureText(error) }),
        }),
      );
  }));
}

/** Prepared editing: the run is ready and its desired state is paused. */
const editableOf = (view: HarnessView): boolean =>
  view.runStatus === "ready" && view.harnessState?.state?.execution.desired === "paused";

const gameIdOf = (view: HarnessView): string => view.harnessState?.game_id ?? "";

const RunSetupDef = Html.component({
  name: "RunSetup",
  props: RunSetupProps,
  model: RunSetupModel,
  message: RunSetupMessage,
  events: RunSetupEvents,
});

const requestForm = (patch: Partial<FormState>) => RunSetupEvents.RequestedForm({ patch });

export const RunSetup = RunSetupDef.make({
  init: () => ({ revision: null, message: "" }),
  update: {
    ChangedRunSource: ($, { editable, gameId }) =>
      gameId && editable ? $.evolve({ revision: null }).run(LoadRunConfiguration.make({ gameId })) : $.evolve({ revision: null }),
    SucceededLoadRunConfiguration: ($, { revision }) => $.evolve({ revision }),
    FailedLoadRunConfiguration: ($) => $.evolve({ message: "Could not load saved settings" }),
    ClickedSave: ($) => {
      const { form, view } = $.props;
      const gameId = view.harnessState?.game_id;
      return $.run(SaveRunConfiguration.make({
        body: {
          ...(gameId === undefined ? {} : { gameId }),
          expectedRevision: $.model.revision,
          settings: {
            desired_workers: Number(form.maxWorkers),
            agent_timeout_seconds: Number(form.agentTimeoutSeconds),
            provider: form.provider,
            model: form.model,
            thinking_level: form.thinkingLevel,
            sandbox_profile: form.sandboxProfile,
          },
        },
      }));
    },
    SucceededSaveRunConfiguration: ($, { revision }) => $.evolve({ revision, message: "Settings saved. Run remains paused." }),
    FailedSaveRunConfiguration: ($, { message }) => $.evolve({ message }),
    ClickedApply: ($) => {
      const gameId = $.props.view.harnessState?.game_id;
      return $.run(ApplyDesiredWorkers.make({
        body: { ...(gameId === undefined ? {} : { gameId }), workers: Number($.props.form.maxWorkers) },
      }));
    },
    SucceededApplyDesiredWorkers: ($, { desired, previous }) =>
      $.evolve({ message: `Workers ${previous} → ${desired}. The run applies it within seconds.` }),
    FailedApplyDesiredWorkers: ($, { message }) => $.evolve({ message }),
    ChangedWorkers: ($, { value }) => $.emit(requestForm(schedulingForWorkers(Number(value)))),
    ChangedTimeout: ($, { value }) => $.emit(requestForm({ agentTimeoutSeconds: workerTimeoutSecondsFromMinutes(value) })),
    ChangedSandbox: ($, { value }) => $.emit(requestForm({ sandboxProfile: value })),
    ChangedProvider: ($, { value }) => $.emit(requestForm({ provider: value })),
    ChangedModel: ($, { value }) => $.emit(requestForm({ model: value })),
    ChangedThinking: ($, { value }) => $.emit(requestForm({ thinkingLevel: value })),
  },
  // The saved revision belongs to one game in prepared editing: a change of either reloads it.
  subscriptions: ($) => [
    Subscription.make("runSource", [gameIdOf($.props.view), editableOf($.props.view)], ([gameId, editable]) =>
      Stream.make(RunSetupMessage.ChangedRunSource({ gameId, editable }))),
  ],
  view: (h, model) => {
    const { form, view } = h.props;
    const editable = editableOf(view);
    // Outside prepared editing, the worker count alone stays live on a ready, active, or paused Run.
    const liveWorkers = !editable && ["ready", "active", "paused"].includes(view.runStatus);
    const saving = h.isRunning(SaveRunConfiguration) || h.isRunning(ApplyDesiredWorkers);
    return h.div.class("grid gap-3 p-3").children(
      editable
        ? h.button.key("save").attr("type", "button").disabled(saving || model.revision === null).on("click", RunSetupMessage.ClickedSave()).class("rounded border p-2")
          .children(saving ? "Saving…" : "Save Worker Settings")
        : null,
      liveWorkers
        ? h.button.key("apply").attr("type", "button").disabled(saving || !gameIdOf(view)).on("click", RunSetupMessage.ClickedApply()).class("rounded border p-2")
          .children(saving ? "Applying…" : "Apply Worker Count")
        : null,
      model.message ? h.p.key("status").attr("role", "status").children(model.message) : null,
      h.div.key("cards").class("grid gap-3").children(
        ConfigCard(h, {
          label: "Worker Config",
          children: [h.div.class("grid gap-2").children(
            h.div.class("grid grid-cols-1 gap-2").children(
              SelectField(h, {
                className: twoColumnConfigFieldClass,
                label: "Num workers",
                onChange: (value) => RunSetupMessage.ChangedWorkers({ value }),
                options: workerCountChoices(form.maxWorkers),
                value: form.maxWorkers,
              }),
              Field(h, {
                className: twoColumnConfigFieldClass,
                label: "Timeout (min)",
                min: 1,
                onInput: (value) => RunSetupMessage.ChangedTimeout({ value }),
                step: 1,
                type: "number",
                value: workerTimeoutMinutes(form.agentTimeoutSeconds),
              }),
              SelectField(h, {
                className: twoColumnConfigFieldClass,
                label: "Sandbox",
                onChange: (value) => RunSetupMessage.ChangedSandbox({ value }),
                options: sandboxProfileOptions,
                value: form.sandboxProfile,
              }),
            ),
          )],
        }),
        ConfigCard(h, {
          label: "Worker Agent",
          children: [h.div.class("grid grid-cols-1 gap-2").children(
            SelectField(h, {
              className: twoColumnConfigFieldClass,
              label: "Provider",
              onChange: (value) => RunSetupMessage.ChangedProvider({ value }),
              options: providerOptions,
              value: form.provider,
            }),
            SelectField(h, {
              className: twoColumnConfigFieldClass,
              label: "Model",
              onChange: (value) => RunSetupMessage.ChangedModel({ value }),
              options: [...RUN_MODEL_OPTIONS],
              value: form.model,
            }),
            SelectField(h, {
              className: twoColumnConfigFieldClass,
              label: "Thinking",
              onChange: (value) => RunSetupMessage.ChangedThinking({ value }),
              options: thinkingOptions,
              value: form.thinkingLevel,
            }),
          )],
        }),
      ),
    );
  },
}).pipe(Component.provide(Layer.mergeAll(LoadRunConfiguration.layer, SaveRunConfiguration.layer, ApplyDesiredWorkers.layer)));
