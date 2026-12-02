/**
 * The harness agents browser: the worker states of one epoch, filtered and
 * paged, and the kernel trace of the selected one. A component: it owns the
 * epoch, the outcome filter, the page and the loaded trace. The harness page
 * owns the selection (React: selectedWorkerStateId and onSelectWorkerState).
 *
 * The trace loads while a worker state is selected: a Subscription keyed on
 * the selection and its identity (React: the useEffect on the same deps).
 */
import { type KernelTraceSessionDetail, type KernelTraceSessionListResponse, KERNEL_TRACE_READ_PATHS } from "@codecaine-ai/agent-kernel-viewer-core";
import { Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Context, Data, Effect, Layer, Schema, Stream } from "effect";
import { activeWorkerClaims, mergeActiveWorkerState, workerStateKey } from "@/components/details-rail/_components/worker-reports";
import { ALL_EPOCHS, CURRENT_EPOCH, currentEpochId, epochOptionsFor } from "@/components/details-rail/_components/worker-reports/epoch-selector";
import { reportBorderClass, reportFinishLabel, reportOutcomeDescription, reportScoreDelta, type WorkerStateFilter } from "@/components/details-rail/_lib/worker-reports";
import { DashboardValue, HarnessViewValue, RunDetailsValue } from "@/domain/values";
import { ChevronLeft, ChevronRight } from "@/icons";
import { fetchJsonEffect, type KernelStatusPayload } from "@/lib/api";
import { FormState } from "@/lib/api-types";
import { ago, asArray, asObject, type Dashboard, delta, type JsonObject, numberValue, type RunDetails, text } from "@/lib/format";
import { TraceDetailViewer } from "@/pages/workspace/trace/TraceDetailViewer";
import { buildAgentListModel, findEpochTraceContainer, findWorkerTraceContainer, traceSessionMatchesContext, workerTraceContainerId } from "./model";

const KernelTraceDetailValue = Schema.declare(
  (value: unknown): value is KernelTraceSessionDetail => typeof value === "object" && value !== null && !Array.isArray(value),
  { identifier: "KernelTraceSessionDetail" },
);

const WorkerStateFilterSchema = Schema.declare(
  (value: unknown): value is WorkerStateFilter => typeof value === "string",
  { identifier: "WorkerStateFilter" },
);

export const AgentsBrowserProps = Schema.Struct({
  dashboard: Schema.NullOr(DashboardValue),
  form: FormState,
  loadingRunDetails: Schema.Boolean,
  runDetails: Schema.NullOr(RunDetailsValue),
  view: HarnessViewValue,
  /** The selected worker state; "" is none. */
  selectedWorkerStateId: Schema.String,
});
export type AgentsBrowserProps = typeof AgentsBrowserProps.Type;

const TraceState = Schema.Union([
  Schema.TaggedStruct("Loading", { workerStateId: Schema.String }),
  Schema.TaggedStruct("Loaded", { workerStateId: Schema.String, detail: KernelTraceDetailValue }),
  Schema.TaggedStruct("Failed", { workerStateId: Schema.String, reason: Schema.String }),
]);

export const AgentsBrowserModel = Schema.Struct({
  /** The epoch picked with the arrows; CURRENT_EPOCH follows the newest one. */
  selectedEpoch: Schema.String,
  outcomeFilter: WorkerStateFilterSchema,
  page: Schema.Number,
  /** The selected worker state's trace; null before its load reports. */
  trace: Schema.NullOr(TraceState),
});
export type AgentsBrowserModel = typeof AgentsBrowserModel.Type;

export const AgentsBrowserMessage = UiSchema.TaggedEnum({
  ClickedPreviousEpoch: { epochId: Schema.String },
  ClickedNextEpoch: { epochId: Schema.String },
  ClickedEpochLabel: { epochId: Schema.String },
  ChangedOutcomeFilter: { filter: Schema.String },
  ClickedPreviousPage: {},
  ClickedNextPage: {},
  ClickedAttempt: { workerStateId: Schema.String },
  NeededRunDetails: {},
  LoadedTrace: { workerStateId: Schema.String, detail: KernelTraceDetailValue },
  FailedTrace: { workerStateId: Schema.String, reason: Schema.String },
});
export type AgentsBrowserMessage = typeof AgentsBrowserMessage.Type;

export const AgentsBrowserEvents = UiSchema.TaggedEnum({
  /** React: loadRunDetails(). */
  RequestedRunDetails: {},
  /** The reader opened an epoch's page (React: nav.goToHarness("run", { kind: "epoch", id })). */
  RequestedEpoch: { epochId: Schema.String },
  /** React: onSelectWorkerState(id). */
  SelectedWorkerState: { workerStateId: Schema.String },
});
export type AgentsBrowserEvents = typeof AgentsBrowserEvents.Type;

const AgentsBrowserDef = Html.component({
  name: "AgentsBrowser",
  props: AgentsBrowserProps,
  model: AgentsBrowserModel,
  message: AgentsBrowserMessage,
  events: AgentsBrowserEvents,
});

// ---------------------------------------------------------------------------
// The trace loader
// ---------------------------------------------------------------------------

export interface WorkerTraceIdentity {
  readonly workerStateId: string;
  readonly reportLoaded: boolean;
  readonly claimId: string;
  readonly epochId: string;
  readonly gameId: string;
  readonly harnessId: string;
  readonly runId: string;
}

/** Why a trace could not be shown, as the reader sees it. */
class TraceUnavailable extends Data.TaggedError("TraceUnavailable")<{ readonly reason: string }> {}

const reasonOf = (error: { readonly _tag: string; readonly message?: string; readonly cause?: unknown }): string =>
  error._tag === "Rejected"
    ? error.cause instanceof Error ? error.cause.message : String(error.cause)
    : error.message ?? error._tag;

/** Loads one worker state's kernel trace: by its deterministic ids first, then by session discovery for older traces. */
export class WorkerTraces extends Context.Service<WorkerTraces, {
  readonly load: (identity: WorkerTraceIdentity) => Effect.Effect<KernelTraceSessionDetail, TraceUnavailable>;
}>()("harness/WorkerTraces") {
  static readonly layer = Layer.succeed(this, {
    load: Effect.fnUntraced(function*(identity: WorkerTraceIdentity) {
      if (!identity.reportLoaded) return yield* new TraceUnavailable({ reason: "Worker state is not loaded." });
      const { claimId, epochId, gameId, harnessId, runId, workerStateId } = identity;
      const containerTrace = (containerId: string) => fetchJsonEffect<KernelTraceSessionDetail>(KERNEL_TRACE_READ_PATHS.containerTrace(containerId));
      if (claimId && harnessId && epochId && gameId && runId) {
        const ids = { claimId, epochId, gameId, runId, sessionId: harnessId };
        const direct = yield* fetchJsonEffect<{ trace: KernelTraceSessionDetail | null }>(`/api/kernel/worker-trace?${new URLSearchParams(ids)}`).pipe(
          Effect.map((response) => response.trace),
          // The worker-trace route is missing: derive the container id instead.
          // Legacy traces without deterministic ids fall to session discovery.
          Effect.catch(() =>
            Effect.tryPromise({ try: () => workerTraceContainerId(ids), catch: () => new TraceUnavailable({ reason: "The trace container id could not be derived." }) }).pipe(
              Effect.flatMap(containerTrace),
              Effect.option,
              Effect.map((found) => (found._tag === "Some" ? found.value : null)),
            )
          ),
        );
        if (direct) return direct;
      }
      const status = yield* fetchJsonEffect<KernelStatusPayload>("/api/kernel/status");
      if (!status.enabled) return yield* new TraceUnavailable({ reason: "Kernel trace unavailable." });
      const response = yield* fetchJsonEffect<KernelTraceSessionListResponse>(KERNEL_TRACE_READ_PATHS.listTraceSessions);
      const candidateIds = response.trace_sessions
        .filter((session) => traceSessionMatchesContext(session, gameId, harnessId))
        .sort((left, right) =>
          Date.parse(right.latestEventAt ?? right.updatedAt ?? right.createdAt ?? "") - Date.parse(left.latestEventAt ?? left.updatedAt ?? left.createdAt ?? "")
        )
        .map((session) => session.id);
      if (candidateIds.length === 0) return yield* new TraceUnavailable({ reason: "No kernel trace session was recorded for this harness." });
      for (const sessionId of candidateIds) {
        const sessionDetail = yield* fetchJsonEffect<KernelTraceSessionDetail>(KERNEL_TRACE_READ_PATHS.traceSessionDetail(sessionId));
        let container = findWorkerTraceContainer(sessionDetail, { claimId }, workerStateId, runId);
        if (!container) {
          // Harness traces are capped at 500 containers. Long-lived harnesses can
          // return the current epoch but omit its worker children, so read
          // that smaller subtree before deciding the trace is missing.
          const epochContainer = findEpochTraceContainer(sessionDetail, epochId, runId);
          if (epochContainer) {
            const epochDetail = yield* containerTrace(epochContainer.id);
            container = findWorkerTraceContainer(epochDetail, { claimId }, workerStateId, runId);
          }
        }
        if (!container) continue;
        return yield* containerTrace(container.id);
      }
      return yield* new TraceUnavailable({ reason: "No kernel trace was recorded for this agent." });
    }, (effect) => Effect.mapError(effect, (error) => (error._tag === "TraceUnavailable" ? error : new TraceUnavailable({ reason: reasonOf(error) })))),
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const PAGE_SIZE = 10;

function loadedWorkerStates(dashboard: Dashboard | null, runDetails: RunDetails | null) {
  const recent = (dashboard?.workerStates ?? []).map(asObject);
  const full = asArray(runDetails?.workerStates).map(asObject);
  return { loadedAll: full.length > 0, workerStates: full.length > 0 ? full : recent };
}

function targetTitle(report: JsonObject) {
  const target = asObject(report.target);
  return {
    sourcePath: text(report.sourcePath, text(target.sourcePath, text(report.unit, text(target.unit)))),
    symbol: text(report.symbol, text(target.symbol, "worker state")),
  };
}

function workerReportFor(dashboard: Dashboard | null, runDetails: RunDetails | null, workerStateId: string): JsonObject | null {
  const { workerStates } = loadedWorkerStates(dashboard, runDetails);
  const report = workerStates.find((state) => workerStateKey(state) === workerStateId) ?? null;
  const claim = activeWorkerClaims(dashboard, runDetails).find((candidate) => text(candidate.workerStateId) === workerStateId) ?? null;
  return claim ? mergeActiveWorkerState(claim, report) : report;
}

/** The trace identity of the selected worker state, as React's effect read it. */
export function workerTraceIdentity(props: AgentsBrowserProps): WorkerTraceIdentity {
  const report = workerReportFor(props.dashboard, props.runDetails, props.selectedWorkerStateId);
  return {
    workerStateId: props.selectedWorkerStateId,
    reportLoaded: Boolean(report),
    claimId: text(report?.claimId, text(asObject(report?.activeClaim).claimId)),
    epochId: text(report?.epochId, text(asObject(report?.activeClaim).epochId)),
    gameId: text(props.view.game?.id, props.form.gameId),
    harnessId: text(props.view.harnessId),
    runId: text(asObject(props.dashboard?.status?.run).id, text(props.runDetails?.runId)),
  };
}

/** The list the sidebar shows: the epoch, the filter counts and the page. */
function agentListView(props: AgentsBrowserProps, model: AgentsBrowserModel) {
  const { dashboard, runDetails } = props;
  const { workerStates } = loadedWorkerStates(dashboard, runDetails);
  const claims = activeWorkerClaims(dashboard, runDetails);
  const activeIds = new Set(claims.map((claim) => text(claim.workerStateId)).filter(Boolean));
  const statesById = new Map(workerStates.map((state) => [workerStateKey(state), state]));
  const activeReports = claims.map((claim) => mergeActiveWorkerState(claim, statesById.get(text(claim.workerStateId)) ?? null));
  const completed = workerStates.filter((state) => !activeIds.has(workerStateKey(state)));
  const allReports = [...activeReports, ...completed];
  const knownEpochs = [...asArray(dashboard?.epochTargets).map(asObject), ...asArray(runDetails?.epochTargets).map(asObject)];
  const options = epochOptionsFor(allReports, knownEpochs);
  const currentId = currentEpochId(options);
  const selected = model.selectedEpoch;
  const safeEpoch = selected === CURRENT_EPOCH
    ? currentId
    : selected === ALL_EPOCHS || options.some((option) => option.id === selected)
    ? selected
    : currentId;
  const { counts, filters, reports: visible } = buildAgentListModel(allReports, safeEpoch, model.outcomeFilter, activeIds);
  const epochs = options.filter((option) => option.id !== ALL_EPOCHS);
  const selectedIndex = Math.max(0, epochs.findIndex((option) => option.id === safeEpoch));
  const selectedOption = safeEpoch === ALL_EPOCHS ? options.find((option) => option.id === ALL_EPOCHS) : epochs[selectedIndex];
  const older = safeEpoch !== ALL_EPOCHS ? epochs[selectedIndex + 1] : undefined;
  const newer = safeEpoch !== ALL_EPOCHS ? epochs[selectedIndex - 1] : undefined;
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const currentPage = Math.min(model.page, pageCount - 1);
  const pagedVisible = visible.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE);
  return { activeIds, counts, currentPage, filters, newer, older, pageCount, pagedVisible, selectedOption, visible };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

const squareButton = "inline-flex h-7 w-7 items-center justify-center border border-line text-dim disabled:opacity-40";

const ArrowButton = AgentsBrowserDef.fragment((h, label: string, disabled: boolean, message: AgentsBrowserMessage | undefined, icon: "left" | "right") => {
  const button = h.button.attr("aria-label", label).class(squareButton).disabled(disabled).attr("title", label).attr("type", "button");
  return (message ? button.on("click", message) : button).children(icon === "left" ? ChevronLeft(h, { size: 13 }) : ChevronRight(h, { size: 13 }));
});

const AttemptRow = AgentsBrowserDef.fragment((h, report: JsonObject, active: boolean, selected: boolean) => {
  const id = workerStateKey(report);
  const target = targetTitle(report);
  const fuzzy = numberValue(report.fuzzy ?? asObject(report.target).fuzzy, NaN);
  const outcome = active ? "running" : reportFinishLabel(report);
  const button = h.button
    .attr("aria-pressed", String(selected) as "true" | "false")
    .class(`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 border border-l-[3px] border-line ${active ? "border-l-up" : reportBorderClass(report)} ${selected ? "bg-raised" : "bg-card hover:bg-raised"} px-2 py-1.5 text-left disabled:cursor-default`)
    .disabled(!id)
    .attr("title", id ? "Inspect agent" : "Worker state id unavailable")
    .attr("type", "button");
  return (id ? button.on("click", AgentsBrowserMessage.ClickedAttempt({ workerStateId: id })) : button).children(
    h.span.key("target").class("min-w-0").children(
      h.span.key("symbol").class("block truncate text-[11px] font-semibold text-fg").children(target.symbol),
      h.span.key("path").class("block truncate text-[10px] text-path").children(target.sourcePath || "-"),
    ),
    h.span.key("result").class("grid justify-items-end gap-0.5 text-[10px] text-dim").children(
      h.span.key("outcome").class(active ? "text-up" : "text-soft").attr("title", active ? "Active worker state" : reportOutcomeDescription(report)).children(outcome),
      h.span.key("delta").class(!active && reportScoreDelta(report) > 0 ? "text-up" : "text-dim").children(
        active ? (Number.isFinite(fuzzy) ? `${fuzzy.toFixed(3)}%` : "-") : delta(reportScoreDelta(report)),
      ),
      h.span.key("ago").children(ago(active ? report.heartbeatAt ?? report.claimedAt : report.createdAt)),
    ),
  );
});

const EpochWorkers = AgentsBrowserDef.fragment((h, model: AgentsBrowserModel) => {
  const list = agentListView(h.props, model);
  const { currentPage, newer, older, pageCount, selectedOption } = list;
  const epochLabel = h.button
    .key("epoch")
    .class("truncate text-center text-[11px] font-semibold text-soft hover:text-fg disabled:cursor-default")
    .disabled(!selectedOption)
    .attr("type", "button");
  return h.section.class("grid gap-2").children(
    h.div.key("controls").class("grid gap-1.5 border border-line bg-card p-1.5").children(
      h.div.key("epochs").class("grid grid-cols-[28px_minmax(0,1fr)_28px] items-center gap-1.5").children(
        ArrowButton(h, "Previous epoch", !older, older ? AgentsBrowserMessage.ClickedPreviousEpoch({ epochId: older.id }) : undefined, "left").key("older"),
        (selectedOption ? epochLabel.on("click", AgentsBrowserMessage.ClickedEpochLabel({ epochId: selectedOption.id })) : epochLabel).children(selectedOption?.label ?? "No epochs"),
        ArrowButton(h, "Next epoch", !newer, newer ? AgentsBrowserMessage.ClickedNextEpoch({ epochId: newer.id }) : undefined, "right").key("newer"),
      ),
      h.div.key("filters").class("grid grid-cols-[minmax(0,1fr)_28px_auto_28px] items-center gap-1.5").children(
        h.select
          .key("outcome")
          .attr("aria-label", "Worker outcome")
          .class("min-w-0 border border-line bg-card px-2 py-1 font-mono text-[10px] text-soft")
          .on("change", ({ value }) => AgentsBrowserMessage.ChangedOutcomeFilter({ filter: value }))
          .value(model.outcomeFilter)
          .children(list.filters.map((filter) => h.option.key(filter.id).attr("value", filter.id).children(`${filter.label} · ${list.counts[filter.id]}`))),
        ArrowButton(h, "Previous page", currentPage === 0, AgentsBrowserMessage.ClickedPreviousPage(), "left").key("previous-page"),
        h.span.key("page").class("whitespace-nowrap text-center font-mono text-[10px] text-dim").children(`Page ${currentPage + 1} / ${pageCount}`),
        ArrowButton(h, "Next page", currentPage >= pageCount - 1, AgentsBrowserMessage.ClickedNextPage(), "right").key("next-page"),
      ),
    ),
    h.props.loadingRunDetails ? h.div.key("loading").class("text-[10px] text-dim").children("Loading all agents...") : null,
    h.div.key("list").class("grid gap-1.5").children(
      list.pagedVisible.map((report) => {
        const id = workerStateKey(report);
        return AttemptRow(h, report, list.activeIds.has(id), Boolean(h.props.selectedWorkerStateId) && h.props.selectedWorkerStateId === id).key(id || text(report.claimId));
      }),
      list.visible.length === 0 ? h.div.key("empty").class("border border-dashed border-line2 bg-card p-3 text-xs text-dim").children("No matching worker states.") : null,
    ),
  );
});

const WorkerTraceDetail = AgentsBrowserDef.fragment((h, model: AgentsBrowserModel, workerStateId: string) => {
  const trace = model.trace?.workerStateId === workerStateId ? model.trace : null;
  if (trace?._tag === "Failed") {
    return h.div.class("grid h-full place-items-center border border-dashed border-line2 bg-card p-4 text-center text-xs text-dim").children(trace.reason);
  }
  if (trace?._tag !== "Loaded") return h.div.class("grid h-full place-items-center text-xs text-dim").children("Loading agent trace...");
  return TraceDetailViewer(h, { detail: trace.detail, initialTraceLevel: 0 });
});

const agentsBrowserView = AgentsBrowserDef.view((h, model) => {
  const selectedId = h.props.selectedWorkerStateId;
  return h.div.class("grid h-[calc(100vh-7rem)] min-h-[640px] grid-cols-[minmax(260px,340px)_minmax(0,1fr)] gap-4 max-[780px]:grid-cols-1").children(
    h.aside.key("list").class("grid min-h-0 content-start gap-5 overflow-y-auto border border-line bg-panel p-3").children(EpochWorkers(h, model)),
    h.main.key("detail").class("min-h-0 min-w-0 overflow-hidden").children(
      selectedId
        ? WorkerTraceDetail(h, model, selectedId).key(selectedId)
        : h.div.key("none").class("grid h-full place-items-center border border-dashed border-line2 bg-card text-sm text-dim").children("Select an agent"),
    ),
  );
});

const toFilter = (value: string): WorkerStateFilter => value as WorkerStateFilter;

export const AgentsBrowserNoDeps = AgentsBrowserDef.make({
  init: () => ({ selectedEpoch: CURRENT_EPOCH, outcomeFilter: toFilter("running"), page: 0, trace: null }),
  update: {
    ClickedPreviousEpoch: ($, { epochId }) => $.evolve({ selectedEpoch: epochId, page: 0 }),
    ClickedNextEpoch: ($, { epochId }) => $.evolve({ selectedEpoch: epochId, page: 0 }),
    ClickedEpochLabel: ($, { epochId }) => $.emit(AgentsBrowserEvents.RequestedEpoch({ epochId })),
    ChangedOutcomeFilter: ($, { filter }) => $.evolve({ outcomeFilter: toFilter(filter), page: 0 }),
    ClickedPreviousPage: ($) => $.evolve({ page: Math.max(0, agentListView($.props, $.model).currentPage - 1) }),
    ClickedNextPage: ($) => $.evolve({ page: agentListView($.props, $.model).currentPage + 1 }),
    ClickedAttempt: ($, { workerStateId }) => $.emit(AgentsBrowserEvents.SelectedWorkerState({ workerStateId })),
    NeededRunDetails: ($) => $.emit(AgentsBrowserEvents.RequestedRunDetails()),
    LoadedTrace: ($, { detail, workerStateId }) => $.evolve({ trace: { _tag: "Loaded", workerStateId, detail } }),
    FailedTrace: ($, { reason, workerStateId }) => $.evolve({ trace: { _tag: "Failed", workerStateId, reason } }),
  },
  subscriptions: ($) => {
    const identity = workerTraceIdentity($.props);
    return [
      // React: load the full run details once when none are loaded.
      !$.props.runDetails && !$.props.loadingRunDetails &&
      Subscription.make("run-details", "needed", () => Stream.make(AgentsBrowserMessage.NeededRunDetails())),
      identity.workerStateId !== "" &&
      Subscription.make(
        "trace",
        [identity.workerStateId, identity.reportLoaded, identity.claimId, identity.epochId, identity.gameId, identity.harnessId, identity.runId],
        () =>
          Stream.fromEffect(
            WorkerTraces.use((traces) => traces.load(identity)).pipe(
              Effect.match({
                onSuccess: (detail) => AgentsBrowserMessage.LoadedTrace({ workerStateId: identity.workerStateId, detail }),
                onFailure: (error) => AgentsBrowserMessage.FailedTrace({ workerStateId: identity.workerStateId, reason: error.reason }),
              }),
            ),
          ),
      ),
    ];
  },
  view: agentsBrowserView,
});

export const AgentsBrowser = AgentsBrowserNoDeps.pipe(Component.provide(WorkerTraces.layer));
