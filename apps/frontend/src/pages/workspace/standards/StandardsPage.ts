/**
 * The Standards section: the game's decomp standards in an editor (a
 * family tree, the selected standard, or its draft in a form) or as the
 * effective prompt they render to. The page loads the standards for the
 * game's paths, and reloads them after a save.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Clock, Duration, Effect, Layer, Schema, Stream } from "effect";
import { Button, PageHeader, SubNav } from "@/components/primitives";
import { AlertTriangle, RotateCcw } from "@/icons";
import { dashboardParams, fetchJsonEffect, type ApiError } from "@/lib/api";
import type { FormState, StandardRecord, StandardsPayload } from "@/lib/format";
import type { Rejected } from "@/lib/run";
import { WorkspacePageEvents, WorkspacePageProps, workspaceRoute } from "@/pages/workspace/_lib/page";
import { STANDARDS_VIEWS, StandardsView } from "@/routing";
import { EffectivePreview } from "./_components/EffectivePreview";
import { StandardDetail } from "./_components/StandardDetail";
import { StandardEditForm } from "./_components/StandardEditForm";
import { StandardsTree } from "./_components/StandardsTree";
import { createStandardDraft, groupStandardsByFamily, standardSaveEdit, validateStandardDraft } from "./_components/shared/standards-model";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The standards payload from the server, and a draft record, kept by identity. */
const StandardsPayloadValue = Schema.declare((value: unknown): value is StandardsPayload => isRecord(value) && Array.isArray(value.records), { identifier: "StandardsPayload" });
const StandardRecordValue = Schema.declare((value: unknown): value is StandardRecord => isRecord(value) && typeof value.id === "string", { identifier: "StandardRecord" });

const StandardsQuery = {
  gameId: Schema.String,
  usePathOverrides: Schema.Boolean,
  repoRoot: Schema.String,
  stateDir: Schema.String,
  graphDbPath: Schema.String,
};

export const StandardsPageModel = Schema.Struct({
  loading: Schema.Boolean,
  payload: Schema.NullOr(StandardsPayloadValue),
  error: Schema.String,
  selectedId: Schema.String,
  draft: Schema.NullOr(StandardRecordValue),
  saveError: Schema.String,
  validationErrors: Schema.Array(Schema.String),
  collapsedFamilies: Schema.Array(Schema.String),
  copied: Schema.Boolean,
});
type StandardsPageModel = typeof StandardsPageModel.Type;

export const StandardsPageMessage = UiSchema.TaggedEnum({
  ChangedStandardsQuery: StandardsQuery,
  SucceededLoadStandards: { payload: StandardsPayloadValue },
  FailedLoadStandards: { error: Schema.String },
  ClickedRetry: {},
  ClickedView: { view: StandardsView },
  ClickedFamily: { family: Schema.String },
  ClickedRecord: { id: Schema.String },
  ClickedNew: {},
  CompletedStampDraft: { now: Schema.Number },
  ClickedEdit: {},
  EditedDraft: { draft: StandardRecordValue },
  ClickedRevert: {},
  ClickedValidate: {},
  ClickedSave: {},
  SucceededSaveStandard: { ok: Schema.Boolean, errors: Schema.Array(Schema.String) },
  FailedSaveStandard: { error: Schema.String },
  ClickedCopyXml: {},
  SucceededWriteClipboard: {},
  FailedWriteClipboard: {},
  CompletedWaitBeforeCopyReset: {},
});

const M = StandardsPageMessage;

const failureText = (error: ApiError | Rejected): string =>
  error._tag === "ApiError" ? error.message : error.cause instanceof Error ? error.cause.message : String(error.cause);

const queryOf = (form: FormState) => ({
  gameId: form.gameId,
  usePathOverrides: form.usePathOverrides,
  repoRoot: form.repoRoot,
  stateDir: form.stateDir,
  graphDbPath: form.graphDbPath,
});

/** A later load replaces an earlier one still in flight. */
export class LoadStandards extends Command.Service<LoadStandards>()("standards/LoadStandards", {
  args: StandardsQuery,
  success: StandardsPageMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return (form) =>
      fetchJsonEffect<StandardsPayload>(`/api/standards?${dashboardParams(form)}`).pipe(
        Effect.match({
          onSuccess: (payload) => M.SucceededLoadStandards({ payload }),
          onFailure: (error) => M.FailedLoadStandards({ error: failureText(error) }),
        }),
      );
  }));
}

export class SaveStandard extends Command.Service<SaveStandard>()("standards/SaveStandard", {
  args: { ...StandardsQuery, edit: Schema.Record(Schema.String, Schema.Unknown) },
  success: StandardsPageMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ edit, ...form }) =>
      fetchJsonEffect<{ ok: boolean; errors?: string[] }>(`/api/standards?${dashboardParams(form)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ edit }),
      }).pipe(
        Effect.match({
          onSuccess: (result) => M.SucceededSaveStandard({ ok: result.ok, errors: result.errors ?? ["Save failed."] }),
          onFailure: (error) => M.FailedSaveStandard({ error: failureText(error) }),
        }),
      );
  }));
}

class WriteClipboard extends Command.Service<WriteClipboard>()("standards/WriteClipboard", {
  args: { text: Schema.String },
  success: StandardsPageMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ text }) =>
      Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
        Effect.match({ onSuccess: () => M.SucceededWriteClipboard(), onFailure: () => M.FailedWriteClipboard() }),
      );
  }));
}

/** A new draft's id carries the time it was drafted. */
export const StampDraft = Command.make("StampDraft", {}, () => Clock.currentTimeMillis.pipe(Effect.map((now) => M.CompletedStampDraft({ now }))));

const WaitBeforeCopyReset = Command.make("WaitBeforeCopyReset", { mode: "switch" }, () =>
  Effect.sleep(Duration.millis(1500)).pipe(Effect.as(M.CompletedWaitBeforeCopyReset())));

/** Keeps the selection while its record is still there, else selects the first. */
const keptSelection = (current: string, records: ReadonlyArray<StandardRecord>): string =>
  current && records.some((record) => record.id === current) ? current : (records[0]?.id ?? "");

const selectedOf = (model: StandardsPageModel): StandardRecord | null =>
  model.payload?.records.find((record) => record.id === model.selectedId) ?? null;

const StandardsPageDef = Html.component({
  name: "StandardsPage",
  props: WorkspacePageProps,
  model: StandardsPageModel,
  message: StandardsPageMessage,
  events: WorkspacePageEvents,
});

export const StandardsPageNoDeps = StandardsPageDef.make({
  init: () => ({
    loading: true,
    payload: null,
    error: "",
    selectedId: "",
    draft: null,
    saveError: "",
    validationErrors: [],
    collapsedFamilies: [],
    copied: false,
  }),
  update: {
    ChangedStandardsQuery: ($, { _tag, ...query }) => $.evolve({ loading: true, error: "" }).run(LoadStandards.make(query)),
    SucceededLoadStandards: ($, { payload }) =>
      $.evolve({ loading: false, payload, error: "", selectedId: (current) => keptSelection(current, payload.records) }),
    FailedLoadStandards: ($, { error }) => $.evolve({ loading: false, payload: null, error, selectedId: "" }),
    ClickedRetry: ($) => $.evolve({ loading: true, error: "" }).run(LoadStandards.make(queryOf($.props.form))),
    ClickedView: ($, { view }) => {
      const route = workspaceRoute($.props.route);
      return $.emit(WorkspacePageEvents.RequestedNavigate({
        route: { kind: "workspace", section: "standards", standardsView: view, ...(route.gameId === undefined ? {} : { gameId: route.gameId }) },
      }));
    },
    ClickedFamily: ($, { family }) =>
      $.evolve({ collapsedFamilies: (current) => (current.includes(family) ? current.filter((item) => item !== family) : [...current, family]) }),
    ClickedRecord: ($, { id }) => $.evolve({ selectedId: id, draft: null, saveError: "", validationErrors: [] }),
    ClickedNew: ($) => $.run(StampDraft.make({})),
    CompletedStampDraft: ($, { now }) => {
      const draft = createStandardDraft(now);
      return $.evolve({ draft, selectedId: draft.id });
    },
    ClickedEdit: ($) => {
      const selected = selectedOf($.model);
      return selected ? $.evolve({ draft: { ...selected } }) : $.model;
    },
    EditedDraft: ($, { draft }) => $.evolve({ draft }),
    ClickedRevert: ($) => $.evolve({ draft: null, saveError: "", validationErrors: [] }),
    ClickedValidate: ($) => {
      const editing = $.model.draft ?? selectedOf($.model);
      return editing ? $.evolve({ validationErrors: validateStandardDraft(editing) }) : $.model;
    },
    ClickedSave: ($) => {
      const draft = $.model.draft;
      if (!draft) return $.model;
      const errors = validateStandardDraft(draft);
      if (errors.length > 0) return $.evolve({ validationErrors: errors });
      return $.evolve({ validationErrors: [], saveError: "" }).run(SaveStandard.make({ ...queryOf($.props.form), edit: standardSaveEdit(draft) }));
    },
    SucceededSaveStandard: ($, { errors, ok }) =>
      ok
        ? $.evolve({ draft: null, loading: true, error: "" }).run(LoadStandards.make(queryOf($.props.form)))
        : $.evolve({ validationErrors: errors }),
    FailedSaveStandard: ($, { error }) => $.evolve({ saveError: error }),
    ClickedCopyXml: ($) => {
      const xml = $.model.payload?.effectiveXml || "";
      return xml ? $.run(WriteClipboard.make({ text: xml })) : $.model;
    },
    SucceededWriteClipboard: ($) => $.evolve({ copied: true }).run(WaitBeforeCopyReset.make({})),
    FailedWriteClipboard: ($) => $.evolve({ copied: false }),
    CompletedWaitBeforeCopyReset: ($) => $.evolve({ copied: false }),
  },
  // The standards belong to the game's paths: a change reloads them.
  subscriptions: ($) => {
    const { form } = $.props;
    return [
      Subscription.make(
        "standardsQuery",
        [form.gameId, form.usePathOverrides, form.repoRoot, form.stateDir, form.graphDbPath],
        ([gameId, usePathOverrides, repoRoot, stateDir, graphDbPath]) =>
          Stream.make(M.ChangedStandardsQuery({ gameId, usePathOverrides, repoRoot, stateDir, graphDbPath })),
      ),
    ];
  },
  view: (h, model) => {
    const { route, view } = h.props;
    const activeView = workspaceRoute(route).standardsView ?? "edit";
    return h.div.class("contents").children(
      PageHeader(h, { kicker: view.game?.displayName ?? "No game selected", title: "Standards" }),
      h.div.class("flex min-h-0 flex-1 flex-col").children(
        h.div.class("flex items-center gap-2 border-b border-line bg-card px-4 py-2").children(
          SubNav(h, {
            items: STANDARDS_VIEWS.map((item) => ({
              active: item.id === activeView,
              id: item.id,
              label: item.label,
              onClick: () => M.ClickedView({ view: item.id }),
            })),
          }),
        ),
        activeView === "edit"
          ? Editor(h, model)
          : h.div.class("min-h-0 flex-1 overflow-auto").children(h.div.class("mx-auto grid w-full max-w-7xl gap-4 p-4").children(Rendered(h, model))),
      ),
    );
  },
});

const Editor = StandardsPageDef.fragment((h, model: StandardsPageModel) => {
  if (model.loading) {
    return h.div.class("flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-dim").children("Loading standards…");
  }
  if (model.error) {
    return h.div.class("flex min-h-0 flex-1 items-center justify-center p-6").children(
      h.div.class("max-w-md border border-down/40 bg-card p-4").children(
        h.div.class("flex items-start gap-2 text-xs text-down").children(
          AlertTriangle(h, { className: "mt-0.5 shrink-0", size: 14 }),
          h.span.class("min-w-0").children(model.error),
        ),
        h.div.class("mt-3").children(Button(h, { children: "Retry", icon: RotateCcw(h, { size: 13 }), onClick: M.ClickedRetry(), type: "button" })),
      ),
    );
  }
  const records = model.payload?.records ?? [];
  const examples = model.payload?.examples ?? [];
  const selected = selectedOf(model);
  const draft = model.draft;
  const saving = h.isRunning(SaveStandard);
  const tree = StandardsTree(h, {
    collapsedFamilies: model.collapsedFamilies,
    groups: groupStandardsByFamily(records),
    onNewRecord: M.ClickedNew(),
    onSelectRecord: (id) => M.ClickedRecord({ id }),
    onToggleFamily: (family) => M.ClickedFamily({ family }),
    records,
    selectedId: model.selectedId,
    sourcePath: model.payload?.sourcePath,
  });
  return h.div.class("flex min-h-0 flex-1 flex-col").children(
    draft
      ? h.div.key("editing").class("grid min-h-0 flex-1 grid-cols-[340px_minmax(0,1fr)] gap-px bg-line ").children(
        tree,
        h.div.class("min-h-0 overflow-y-auto bg-panel").children(
          StandardEditForm(h, {
            draft,
            onChange: (next) => M.EditedDraft({ draft: next }),
            onRevert: M.ClickedRevert(),
            onSave: M.ClickedSave(),
            onValidate: M.ClickedValidate(),
            saveError: model.saveError,
            saving,
            validationErrors: model.validationErrors,
          }),
        ),
      )
      : h.div.key("reading").class("grid min-h-0 flex-1 grid-cols-[340px_minmax(360px,1fr)] gap-px bg-line").children(
        tree,
        selected
          ? h.div.class("min-h-0 overflow-y-auto bg-panel").children(
            StandardDetail(h, {
              examples: examples.filter((example) => example.standardId === selected.id),
              onEdit: M.ClickedEdit(),
              record: selected,
            }),
          )
          : h.div.class("flex items-center justify-center bg-panel p-6 text-xs text-dim").children("Select a standard to inspect or edit it."),
      ),
    model.payload?.warnings.length
      ? h.div.key("warnings").class("shrink-0 border-t border-warn/30 bg-warn/5 px-4 py-1.5 text-[11px] text-warn").children(model.payload.warnings.join(" "))
      : null,
  );
});

const Rendered = StandardsPageDef.fragment((h, model: StandardsPageModel) => {
  const title = h.div.class("panel-heading ").children("Effective Prompt");
  if (model.loading) {
    return h.section.class("border border-line bg-panel p-4 ").children(title, h.p.class("m-0 text-xs text-dim").children("Loading rendered prompt…"));
  }
  if (model.error) {
    return h.section.class("border border-line bg-panel p-4 border-down/50").children(
      title,
      h.div.class("flex items-start gap-2 text-xs text-down").children(
        AlertTriangle(h, { className: "mt-0.5 shrink-0", size: 14 }),
        h.span.class("min-w-0").children(model.error),
      ),
    );
  }
  return EffectivePreview(h, { copied: model.copied, onCopy: M.ClickedCopyXml(), payload: model.payload });
});

export const StandardsPage = StandardsPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(LoadStandards.layer, SaveStandard.layer, WriteClipboard.layer)),
);
