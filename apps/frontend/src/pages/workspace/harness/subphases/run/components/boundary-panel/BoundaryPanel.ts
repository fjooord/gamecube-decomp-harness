/**
 * The epoch boundary panel: the current boundary's steps, its prior
 * attempts, the recent boundaries, and the drawer with one step's full
 * detail. A component: it owns which step rows are open, the drawer's
 * target and its loaded detail, and the clock of the running steps.
 *
 * React kept the drawer's context (form, run, epoch, attempt) in a context
 * provider; here the view passes the epoch and the attempt to each row.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";
import { formatElapsed } from "@/components/details-rail/_lib/time";
import { PanelSection, PanelTitle, Pill } from "@/components/primitives";
import { DashboardValue, HarnessViewValue } from "@/domain/values";
import { dashboardParams, fetchJsonEffect } from "@/lib/api";
import { FormState } from "@/lib/api-types";
import { BoundaryStepDetail } from "@/lib/boundary-step-detail-types";
import { clock, type Dashboard } from "@/lib/format";
import type { HarnessView } from "@/pages/workspace/_lib/types";
import {
  boundaryPanelModel,
  boundaryViewSummary,
  type BoundaryStepRow,
  type PriorAttemptModel,
  priorAttemptModels,
  recentBoundaries,
  STEP_GLYPHS,
  stepLabel,
} from "./_lib/boundary-model";
import { BoundaryDetailTarget } from "./_lib/detail-context";
import { artifactPreview, detailSections, eventSummary } from "./_lib/step-detail-model";

const BoundaryPanelProps = Schema.Struct({
  dashboard: Schema.NullOr(DashboardValue),
  form: FormState,
  runId: Schema.String,
  view: HarnessViewValue,
});
type BoundaryPanelProps = typeof BoundaryPanelProps.Type;

const DetailState = Schema.Union([
  Schema.TaggedStruct("Loading", {}),
  Schema.TaggedStruct("Loaded", { detail: BoundaryStepDetail }),
  Schema.TaggedStruct("Failed", { reason: Schema.String }),
]);

const BoundaryPanelModel = Schema.Struct({
  /** The step rows the reader opened, by row id (see `rowId`). */
  expanded: Schema.Array(Schema.String),
  /** The step the drawer shows; null when it is closed. */
  detailTarget: Schema.NullOr(BoundaryDetailTarget),
  /** The drawer's detail: loading, loaded or failed; null before a fetch. */
  detail: Schema.NullOr(DetailState),
  /** One-second ticks while a step runs, so the elapsed times move. */
  ticks: Schema.Number,
});
type BoundaryPanelModel = typeof BoundaryPanelModel.Type;

export const BoundaryPanelMessage = UiSchema.TaggedEnum({
  ClickedStepRow: { rowId: Schema.String },
  ClickedStepDetail: { target: BoundaryDetailTarget },
  ClickedCloseDetail: {},
  ClickedDetailBackdrop: {},
  PressedEscape: {},
  ClickedCopyJson: {},
  SucceededFetchBoundaryStepDetail: { detail: BoundaryStepDetail },
  FailedFetchBoundaryStepDetail: { reason: Schema.String },
  Ticked: {},
});
export type BoundaryPanelMessage = typeof BoundaryPanelMessage.Type;

const BoundaryPanelDef = Html.component({
  name: "BoundaryPanel",
  props: BoundaryPanelProps,
  model: BoundaryPanelModel,
  message: BoundaryPanelMessage,
});

export class FetchBoundaryStepDetail extends Command.Service<FetchBoundaryStepDetail>()("harness/FetchBoundaryStepDetail", {
  args: { form: FormState, runId: Schema.String, target: BoundaryDetailTarget },
  success: BoundaryPanelMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(({ form, runId, target }) =>
    fetchJsonEffect<BoundaryStepDetail>(`/api/run/boundary-step-detail?${new URLSearchParams({
      ...Object.fromEntries(dashboardParams(form)),
      runId,
      epochId: target.epochId,
      attempt: String(target.attempt),
      step: target.step,
    })}`).pipe(
      Effect.match({
        onSuccess: (detail) => BoundaryPanelMessage.SucceededFetchBoundaryStepDetail({ detail }),
        onFailure: (error) => BoundaryPanelMessage.FailedFetchBoundaryStepDetail({ reason: error.message }),
      }),
    )
  );
}

/** Writes the drawer's detail to the clipboard; a missing clipboard does nothing, as in React. */
export class WriteDetailClipboard extends Command.Service<WriteDetailClipboard>()("harness/WriteDetailClipboard", {
  args: { text: Schema.String },
}) {
  static readonly layer = this.toLayer(({ text }) =>
    Effect.tryPromise(() => navigator.clipboard?.writeText(text) ?? Promise.resolve()).pipe(Effect.ignore)
  );
}

/** A step row's id: its scope (the current attempt, or one epoch's attempt) and its step. */
const rowId = (scope: string, row: BoundaryStepRow) => `${scope}:${row.key}`;
const CURRENT_SCOPE = "current";

function errorFirstLine(error: string): string {
  const line = error.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

function time(value: string | null): string {
  return value ? clock(value) : "—";
}

const hasRunningRow = (props: BoundaryPanelProps): boolean => {
  const model = boundaryPanelModel(props.dashboard, props.view.harnessState?.run?.scheduler_condition === "boundary");
  const running = (rows: ReadonlyArray<BoundaryStepRow>) => rows.some((row) => row.state === "running");
  return (model !== null && (running(model.rows) || model.priorAttempts.some((attempt) => running(attempt.rows))))
    || recentBoundaries(props.dashboard).some((view) => priorAttemptModels(view.attempts).some((attempt) => running(attempt.rows)));
};

const StepExpansion = BoundaryPanelDef.fragment((h, row: BoundaryStepRow) => {
  const hasWindow = Boolean(row.startedAt || row.finishedAt);
  if (!row.expansion && !hasWindow) {
    return h.div.class("border-t border-line bg-card px-8 py-2 text-xs text-dim").children("No structured details were reported.");
  }
  return h.div.class("grid gap-2 border-t border-line bg-card px-8 py-2 text-xs").children(
    row.expansion?.errorText
      ? h.pre.key("error").class("m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words border border-down/40 bg-down/5 p-2 text-[11px] text-down").children(row.expansion.errorText)
      : null,
    hasWindow
      ? h.div.key("window").class("grid grid-cols-[100px_minmax(0,1fr)] gap-2").children(
        h.span.key("label").class("text-dim").children("Window"),
        h.span.key("value").class("break-all text-soft").children(`${row.startedAt ? clock(row.startedAt) : "—"} → ${row.finishedAt ? clock(row.finishedAt) : "—"}`),
      )
      : null,
    (row.expansion?.facts ?? []).map(([label, value]) =>
      h.div.key(`fact:${label}`).class("grid grid-cols-[100px_minmax(0,1fr)] gap-2").children(
        h.span.key("label").class("text-dim").children(label),
        h.span.key("value").class("break-all text-soft").children(value),
      )
    ),
    (row.expansion?.sections ?? []).map((section) =>
      h.div.key(`section:${section.label}`).class("border border-line bg-panel").children(
        h.div.key("label").class("border-b border-line px-2 py-1 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(section.label),
        h.ul.key("values").class("m-0 grid gap-1 p-2 text-soft").children(
          section.values.map((value, index) => h.li.key(`${index}-${value}`).class("list-none break-words").children(value)),
          section.remaining ? h.li.key("remaining").class("list-none text-dim").children(`…and ${section.remaining} more`) : null,
        ),
      )
    ),
  );
});

const StepRow = BoundaryPanelDef.fragment((h, model: BoundaryPanelModel, scope: string, epochId: string, attempt: number, row: BoundaryStepRow) => {
  const id = rowId(scope, row);
  const expanded = model.expanded.includes(id);
  const glyph = STEP_GLYPHS[row.state];
  const duration = row.state === "running" ? formatElapsed(row.startedAt) : row.duration;
  return h.div.class("border-t border-line first:border-t-0").children(
    h.div.key("row").class("grid grid-cols-[minmax(0,1fr)_auto] items-stretch").children(
      h.button
        .key("toggle")
        .class(`grid w-full grid-cols-[14px_minmax(0,1fr)_auto] items-baseline gap-2 px-2.5 py-2 text-left text-xs ${row.expandable ? "cursor-pointer hover:bg-raised" : "cursor-default"}`)
        .disabled(!row.expandable)
        .on("click", BoundaryPanelMessage.ClickedStepRow({ rowId: id }))
        .attr("type", "button")
        .children(
          h.span.key("glyph").class(glyph.className).children(glyph.glyph),
          h.span.key("label").class(`min-w-0 ${row.state === "pending" || row.state === "skipped" ? "text-dim" : "text-soft"}`).children(
            h.span.key("name").class("text-fg").children(row.label),
            row.detail ? h.span.key("detail").class("text-dim").children(` · ${row.detail}`) : null,
          ),
          h.span.key("duration").class("whitespace-nowrap text-dim").children(`${duration}${row.expandable ? (expanded ? " ▴" : " ▾") : ""}`),
        ),
      h.props.runId
        ? h.button
          .key("detail")
          .class("px-2.5 text-[10px] uppercase tracking-[0.1em] text-dim hover:text-soft")
          .on("click", BoundaryPanelMessage.ClickedStepDetail({ target: { epochId, attempt, step: row.key } }))
          .attr("type", "button")
          .children("detail")
        : null,
    ),
    expanded ? StepExpansion(h, row).key("expansion") : null,
  );
});

const StepGrid = BoundaryPanelDef.fragment((h, model: BoundaryPanelModel, scope: string, epochId: string, attempt: number, rows: ReadonlyArray<BoundaryStepRow>) =>
  h.div.class("overflow-hidden border border-line bg-card @[760px]:grid @[760px]:grid-cols-2").children(
    rows.map((row) => StepRow(h, model, scope, epochId, attempt, row).key(rowId(scope, row))),
  )
);

const disclosureSummary = "cursor-pointer select-none list-none px-2.5 py-2 text-[10px] font-bold uppercase tracking-[0.1em] text-dim hover:text-soft";

const PriorAttempts = BoundaryPanelDef.fragment((h, model: BoundaryPanelModel, attempts: ReadonlyArray<PriorAttemptModel>, epochId: string, title: string) => {
  if (!attempts.length) return null;
  return h.details.class("group border border-line bg-card").children(
    h.summary.key("summary").class(disclosureSummary).children(`${title} (${attempts.length})`),
    h.div.key("attempts").class("border-t border-line").children(
      attempts.map((attempt) =>
        h.details.key(String(attempt.attempt)).class("border-t border-line first:border-t-0").children(
          h.summary.key("summary").class("grid cursor-pointer grid-cols-[1fr_auto_auto_auto] gap-3 px-2.5 py-2 text-xs").children(
            h.span.key("attempt").class("text-soft").children(`Attempt ${attempt.attempt}`),
            h.span
              .key("outcome")
              .class(attempt.outcome === "error" ? "text-down" : attempt.outcome === "reconciled" || attempt.outcome === "warning" ? "text-warn" : "text-dim")
              .children(attempt.outcome),
            attempt.failedStepLabel ? h.span.key("failed").class("text-down").children(attempt.failedStepLabel) : h.span.key("failed"),
            h.span.key("duration").class("text-dim").children(attempt.duration),
          ),
          h.div.key("body").class("border-t border-line").children(
            attempt.error
              ? h.div.key("error").class("max-h-48 overflow-auto whitespace-pre-wrap break-words border-b border-line px-2.5 py-2 text-xs text-down").children(attempt.error)
              : null,
            StepGrid(h, model, `${epochId}:${attempt.attempt}`, epochId, attempt.attempt, attempt.rows).key("rows"),
          ),
        )
      ),
    ),
  );
});

const SectionTitle = BoundaryPanelDef.fragment((h, title: string) =>
  h.h3.class("m-0 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(title)
);

const DetailBody = BoundaryPanelDef.fragment((h, detail: BoundaryStepDetail) => {
  const sections = detailSections(detail);
  const events = [...detail.events].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const preClass = "m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words border-t border-line p-2 text-[11px] text-dim";
  return [
    sections.hasError
      ? h.section.key("error").class("grid gap-2").children(
        SectionTitle(h, "Error").key("title"),
        h.pre.key("text").class("m-0 max-h-72 overflow-auto whitespace-pre-wrap break-words border border-down/40 bg-down/5 p-2 text-[11px] text-down").children(detail.error ?? ""),
      )
      : null,
    h.section.key("events").class("grid gap-2").children(
      SectionTitle(h, `Events (${sections.eventCount})`).key("title"),
      events.length
        ? events.map((event) =>
          h.details.key(event.id).class("border border-line bg-card").children(
            h.summary.key("summary").class("cursor-pointer px-2 py-1.5 text-soft").children(eventSummary(event)),
            h.pre.key("payload").class(preClass).children(JSON.stringify(event.payload, null, 2)),
          )
        )
        : h.div.key("none").class("text-dim").children("No events."),
    ),
    detail.artifactDir !== null
      ? h.section.key("artifacts").class("grid gap-2").children(
        SectionTitle(h, "Artifacts").key("title"),
        h.div.key("dir").class("break-all text-dim").children(detail.artifactDir),
        detail.artifacts.map((artifact) => {
          const preview = artifactPreview(artifact);
          return h.details.key(artifact.name).class("border border-line bg-card").children(
            h.summary.key("summary").class("cursor-pointer px-2 py-1.5 text-soft").children(preview.label),
            h.pre.key("text").class(preClass).children(preview.text ?? "binary / not previewed"),
          );
        }),
      )
      : null,
    detail.stderrLog
      ? h.section.key("stderr").class("grid gap-2").children(
        SectionTitle(h, `Run-loop stderr (${sections.logLineCount} lines)`).key("title"),
        h.div.key("path").class("break-all text-dim").children(`${detail.stderrLog.path} · ${time(detail.stderrLog.from)} → ${time(detail.stderrLog.to)}`),
        sections.truncatedLog ? h.div.key("truncated").class("text-warn").children(`(truncated — showing last ${sections.logLineCount})`) : null,
        h.pre.key("lines").class("m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words border border-line bg-card p-2 text-[11px] text-soft").children(detail.stderrLog.lines.join("\n")),
      )
      : null,
    h.button
      .key("copy")
      .class("w-fit border border-line bg-card px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-dim hover:bg-raised hover:text-soft")
      .on("click", BoundaryPanelMessage.ClickedCopyJson())
      .attr("type", "button")
      .children("Copy JSON"),
  ];
});

const StepDetailDrawer = BoundaryPanelDef.fragment((h, target: BoundaryDetailTarget, state: BoundaryPanelModel["detail"]) => {
  const detail = state?._tag === "Loaded" ? state.detail : null;
  return h.div.class("fixed inset-0 z-50 bg-black/40").on("click", BoundaryPanelMessage.ClickedDetailBackdrop()).attr("role", "presentation").children(
    // A click inside the drawer stays there (React: stopPropagation).
    h.aside
      .attr("aria-label", "Boundary step detail")
      .class("ml-auto flex h-full w-[min(720px,100vw)] flex-col border-l border-line bg-panel text-fg")
      .on("click", () => undefined)
      .children(
        h.div.key("head").class("flex items-start gap-3 border-b border-line p-4").children(
          h.div.key("title").class("min-w-0 flex-1").children(
            h.div.key("step").class("text-sm font-semibold").children(stepLabel(target.step)),
            ...(detail
              ? [
                h.div.key("epoch").class("mt-1 text-xs text-soft").children(`Epoch ${detail.ordinal ?? "—"} · attempt ${detail.attempt}`),
                h.div.key("window").class("mt-1 break-all text-[11px] text-dim").children(
                  `Window ${time(detail.window.from)} → ${time(detail.window.to)} · step ${time(detail.stepWindow.from)} → ${time(detail.stepWindow.to)}`,
                ),
              ]
              : [h.div.key("target").class("mt-1 text-xs text-dim").children(`Epoch ${target.epochId} · attempt ${target.attempt}`)]),
          ),
          h.button
            .key("close")
            .class("text-xs uppercase tracking-[0.1em] text-dim hover:text-soft")
            .on("click", BoundaryPanelMessage.ClickedCloseDetail())
            .attr("type", "button")
            .children("close"),
        ),
        h.div.key("body").class("grid flex-1 content-start gap-4 overflow-y-auto p-4 text-xs").children(
          state?._tag === "Loading" ? h.div.key("loading").class("text-dim").children("Loading full detail…") : null,
          state?._tag === "Failed" ? h.div.key("error").class("text-down").children(state.reason) : null,
          ...(detail ? DetailBody(h, detail) : []),
        ),
      ),
  );
});

/** The panel has something to show: a current boundary or a recent one. The parent renders it only then (React returned null). */
export const boundaryPanelVisible = (dashboard: Dashboard | null, view: HarnessView): boolean =>
  boundaryPanelModel(dashboard, view.harnessState?.run?.scheduler_condition === "boundary") !== null || recentBoundaries(dashboard).length > 0;

const boundaryPanelView = BoundaryPanelDef.view((h, model) => {
  const props = h.props;
  const recent = recentBoundaries(props.dashboard);
  const panel = boundaryPanelModel(props.dashboard, props.view.harnessState?.run?.scheduler_condition === "boundary");
  const currentEpochId = panel?.view.epochId ?? "";
  const currentAttempt = panel?.attempt.attempt ?? 0;
  return PanelSection(h, {
    className: "@container grid gap-3",
    children: [
      ...(panel
        ? [
          h.div.key("head").class("flex flex-wrap items-center gap-2").children(
            PanelTitle(h, { className: "mb-0 mr-auto", children: `Epoch ${panel.view.ordinal} boundary` }).key("title"),
            Pill(h, { state: panel.status }).key("status"),
            panel.attemptBadge ? h.span.key("badge").class("status-tag").children(panel.attemptBadge) : null,
            h.span.key("counts").class("text-xs text-dim").children(`${panel.view.admittedCount} admitted · ${panel.view.finishedCount} finished`),
          ),
          panel.reconciledBanner ? h.div.key("reconciled").class("border border-warn/50 bg-warn/10 px-3 py-2 text-xs text-warn").children(panel.reconciledBanner) : null,
          panel.errorBanner
            ? h.div.key("error").class("border border-down/50 bg-down/10 px-3 py-2 text-xs text-down").children(
              h.div.key("text").class("max-h-48 overflow-auto whitespace-pre-wrap break-words").children(panel.errorBanner.error),
              panel.errorBanner.failedStepLabel ? h.div.key("step").class("mt-1 text-soft").children(`Failed step: ${panel.errorBanner.failedStepLabel}`) : null,
              panel.errorBanner.failingTu ? h.div.key("tu").class("mt-1 text-soft").children(`Failing TU: ${panel.errorBanner.failingTu}`) : null,
              h.div.key("retry").class("mt-1 font-semibold").children(panel.errorBanner.retry),
            )
            : null,
          PriorAttempts(h, model, panel.priorAttempts, currentEpochId, "Prior attempts")?.key("prior"),
          StepGrid(h, model, CURRENT_SCOPE, currentEpochId, currentAttempt, panel.rows).key("rows"),
        ]
        : []),
      recent.length
        ? h.details.key("recent").class("group border border-line bg-card").children(
          h.summary.key("summary").class(disclosureSummary).children(`Recent boundaries (${recent.length})`),
          h.div.key("list").class("border-t border-line").children(
            recent.map((item) => {
              const summary = boundaryViewSummary(item);
              return h.details.key(item.epochId).class("border-t border-line first:border-t-0").children(
                h.summary.key("summary").class("grid cursor-pointer grid-cols-[1fr_auto] gap-2 px-2.5 py-2 text-xs text-soft").children(
                  h.span.key("epoch").children(`Epoch ${item.ordinal}`),
                  h.span.key("status").class("text-dim").children(item.boundaryStatus ?? item.epochStatus),
                ),
                h.div.key("body").class("grid gap-2 border-t border-line px-2.5 py-2 text-xs text-dim").children(
                  h.div.key("summary").children(
                    `${summary.attempts} attempt${summary.attempts === 1 ? "" : "s"} · last: ${summary.lastOutcome}`,
                    summary.failedStepLabel ? h.span.key("failed").class("text-down").children(` · failed at ${summary.failedStepLabel}`) : null,
                    summary.error ? h.span.key("error").class("text-down").children(` · ${errorFirstLine(summary.error)}`) : null,
                  ),
                  PriorAttempts(h, model, priorAttemptModels(item.attempts), item.epochId, "Attempts")?.key("attempts"),
                ),
              );
            }),
          ),
        )
        : null,
      model.detailTarget ? StepDetailDrawer(h, model.detailTarget, model.detail).key("drawer") : null,
    ],
  });
});

const closeDetail = BoundaryPanelDef.update(($) => $.evolve({ detailTarget: null, detail: null }));

export const BoundaryPanelNoDeps = BoundaryPanelDef.make({
  init: () => ({ expanded: [], detailTarget: null, detail: null, ticks: 0 }),
  update: {
    ClickedStepRow: ($, { rowId }) =>
      $.evolve({ expanded: (ids) => (ids.includes(rowId) ? ids.filter((id) => id !== rowId) : [...ids, rowId]) }),
    ClickedStepDetail: ($, { target }) =>
      $.props.runId
        ? $.evolve({ detailTarget: target, detail: { _tag: "Loading" } }).run(
          FetchBoundaryStepDetail.make({ form: $.props.form, runId: $.props.runId, target }),
        )
        : $.evolve({ detailTarget: target, detail: null }),
    ClickedCloseDetail: closeDetail,
    ClickedDetailBackdrop: closeDetail,
    PressedEscape: closeDetail,
    ClickedCopyJson: ($) =>
      $.model.detail?._tag === "Loaded"
        ? $.run(WriteDetailClipboard.make({ text: JSON.stringify($.model.detail.detail, null, 2) }))
        : $.model,
    SucceededFetchBoundaryStepDetail: ($, { detail }) =>
      $.model.detailTarget === null ? $.model : $.evolve({ detail: { _tag: "Loaded", detail } }),
    FailedFetchBoundaryStepDetail: ($, { reason }) =>
      $.model.detailTarget === null ? $.model : $.evolve({ detail: { _tag: "Failed", reason } }),
    Ticked: ($) => $.evolve({ ticks: (n) => n + 1 }),
  },
  subscriptions: ($) => [
    $.model.detailTarget !== null &&
    HtmlSubscription.onDocument("keydown", ({ key }) => (key === "Escape" ? BoundaryPanelMessage.PressedEscape() : undefined)),
    hasRunningRow($.props) &&
    Subscription.make("tick", "1 second", (interval) =>
      Stream.tick(interval).pipe(Stream.drop(1), Stream.map(() => BoundaryPanelMessage.Ticked()))),
  ],
  view: boundaryPanelView,
});

export const BoundaryPanel = BoundaryPanelNoDeps.pipe(
  Component.provide(Layer.mergeAll(FetchBoundaryStepDetail.layer, WriteDetailClipboard.layer)),
);
