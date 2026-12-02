import type { Html } from "@effect/ui/html";
import { mergeActiveWorkerState, workerStateKey } from "@/components/details-rail/_components/worker-reports";
import { type EpochOption, epochOptionsFor } from "@/components/details-rail/_components/worker-reports/epoch-selector";
import {
  reportBorderClass,
  reportCountsForReports,
  reportFinishLabel,
  reportOutcome,
  reportOutcomeDescription,
  reportResult,
  reportScoreDelta,
} from "@/components/details-rail/_lib/worker-reports";
import { Button, PanelSection, PanelTitle, StatCard } from "@/components/primitives";
import { ChevronLeft, ChevronRight, RefreshCw } from "@/icons";
import { ago, asArray, asObject, type Dashboard, delta, type JsonObject, num, numberValue, type RunDetails, shortId, text } from "@/lib/format";
import type { HarnessDetail } from "@/routing";

function unionWorkerStates(dashboard: Dashboard | null, runDetails: RunDetails | null): JsonObject[] {
  const byId = new Map<string, JsonObject>();
  for (const report of (dashboard?.workerStates ?? []).map(asObject)) {
    const id = workerStateKey(report);
    if (id) byId.set(id, report);
  }
  for (const report of asArray(runDetails?.workerStates).map(asObject)) {
    const id = workerStateKey(report);
    if (id) byId.set(id, report);
  }
  return [...byId.values()];
}

function allEpochTargets(dashboard: Dashboard | null, runDetails: RunDetails | null): JsonObject[] {
  const byId = new Map<string, JsonObject>();
  const targetId = (target: JsonObject) => text(target.epochTargetId) || `${text(target.epochId)}:${text(target.symbol)}:${text(target.sourcePath)}`;
  for (const target of (dashboard?.epochTargets ?? []).map(asObject)) byId.set(targetId(target), target);
  for (const target of asArray(runDetails?.epochTargets).map(asObject)) byId.set(targetId(target), target);
  return [...byId.values()];
}

function orderedEpochOptions(options: EpochOption[]): EpochOption[] {
  return options.filter((option) => option.id !== "all");
}

/** What the epoch page shows, from the dashboard and the loaded run details. */
function epochDetailModel(dashboard: Dashboard | null, runDetails: RunDetails | null, epochId: string) {
  const workerStates = unionWorkerStates(dashboard, runDetails);
  const knownTargets = allEpochTargets(dashboard, runDetails);
  const allClaims = (dashboard?.activeFiles ?? []).map(asObject);
  const activeClaims = allClaims.filter((claim) => text(claim.epochId) === epochId);
  const reports = workerStates.filter((report) => text(report.epochId) === epochId);
  const targets = knownTargets.filter((target) => text(target.epochId) === epochId);
  const reportsById = new Map(reports.map((report) => [workerStateKey(report), report]));
  const activeIds = new Set(activeClaims.map((claim) => text(claim.workerStateId)).filter(Boolean));
  const attempts = [
    ...activeClaims.map((claim) => mergeActiveWorkerState(claim, reportsById.get(text(claim.workerStateId)) ?? null)),
    ...reports.filter((report) => !activeIds.has(workerStateKey(report))),
  ].sort((left, right) => {
    const activeOrder = Number(Boolean(asObject(right.activeClaim).workerStateId)) - Number(Boolean(asObject(left.activeClaim).workerStateId));
    if (activeOrder !== 0) return activeOrder;
    return text(right.createdAt).localeCompare(text(left.createdAt));
  });
  const found = attempts.length > 0 || targets.length > 0;
  const loadedAll = Array.isArray(runDetails?.workerStates);

  const claimIds = new Set(allClaims.map((claim) => text(claim.workerStateId)).filter(Boolean));
  const reportMap = new Map(workerStates.map((report) => [workerStateKey(report), report]));
  const allAttempts = [
    ...allClaims.map((claim) => mergeActiveWorkerState(claim, reportMap.get(text(claim.workerStateId)) ?? null)),
    ...workerStates.filter((report) => !claimIds.has(workerStateKey(report))),
  ];
  const epochOptions = orderedEpochOptions(epochOptionsFor(allAttempts, knownTargets));
  const currentIndex = epochOptions.findIndex((option) => option.id === epochId);
  const previousEpoch = currentIndex >= 0 ? epochOptions[currentIndex + 1] : undefined;
  const nextEpoch = currentIndex > 0 ? epochOptions[currentIndex - 1] : undefined;
  const ordinalRecord = attempts.find((record) => Number.isFinite(Number(record.epochOrdinal)))
    ?? targets.find((record) => Number.isFinite(Number(record.epochOrdinal)));
  const ordinal = numberValue(ordinalRecord?.epochOrdinal, NaN);
  const epochTitle = `Epoch ${Number.isFinite(ordinal) ? ordinal : shortId(epochId)}`;
  return { activeClaims, attempts, epochTitle, found, loadedAll, nextEpoch, previousEpoch, reports, targets };
}

/** The run details are worth loading: the epoch is not in the loaded window and nothing is loading. */
export const epochNeedsRunDetails = (dashboard: Dashboard | null, runDetails: RunDetails | null, epochId: string, loading: boolean): boolean => {
  if (loading) return false;
  const model = epochDetailModel(dashboard, runDetails, epochId);
  return !model.found && !model.loadedAll;
};

export interface EpochDetailOptions<M> {
  readonly dashboard: Dashboard | null;
  readonly epochId: string;
  readonly loadingRunDetails: boolean;
  readonly runDetails: RunDetails | null;
  /** React: nav.goToHarness(sub, detail). */
  readonly onNavigate: (detail: HarnessDetail | undefined) => M;
  /** React: loadRunDetails(). */
  readonly onLoadRunDetails: M;
}

const EpochPlaceholder = <M>(h: Html.H<M>, { epochId, loadingRunDetails, onLoadRunDetails }: EpochDetailOptions<M>) =>
  PanelSection(h, {
    children: [
      h.div.key("head").class("mb-3 flex flex-wrap items-center justify-between gap-2").children(
        PanelTitle(h, { className: "mb-0", children: `Epoch ${shortId(epochId)} — not in the loaded window yet` }).key("title"),
        Button(h, {
          disabled: loadingRunDetails,
          icon: RefreshCw(h, { size: 13 }),
          onClick: onLoadRunDetails,
          type: "button",
          children: loadingRunDetails ? "Loading" : "Load all worker states",
        }).key("load"),
      ),
      h.div.key("stats").class("grid grid-cols-2 gap-2 @[760px]:grid-cols-3").children(
        StatCard(h, { label: "Worker states", value: "-" }).key("states"),
        StatCard(h, { label: "Exact", value: "-" }).key("exact"),
        StatCard(h, { label: "Active", value: "-" }).key("active"),
      ),
    ],
  });

const BackToRun = <M>(h: Html.H<M>, options: EpochDetailOptions<M>) =>
  Button(h, { icon: ChevronLeft(h, { size: 13 }), onClick: options.onNavigate(undefined), type: "button", children: "Back to Run" });

const AttemptButton = <M>(h: Html.H<M>, options: EpochDetailOptions<M>, report: JsonObject) => {
  const target = asObject(report.target);
  const workerStateId = workerStateKey(report);
  const active = Boolean(asObject(report.activeClaim).workerStateId);
  const pendingReport = active && report.activeReportLoaded !== true;
  const outcomeLabel = pendingReport ? "active" : reportFinishLabel(report);
  const outcomeTitle = pendingReport ? "Active claim without a runner checkpoint report yet." : reportOutcomeDescription(report);
  const reportDelta = reportScoreDelta(report);
  const title = text(target.symbol) || text(report.symbol) || text(target.sourcePath) || text(report.sourcePath) || "worker state";
  const sourcePath = text(target.sourcePath) || text(report.sourcePath) || text(target.unit);
  const button = h.button
    .class(`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-3 border border-l-[3px] border-line ${active ? "border-l-up" : reportBorderClass(report)} bg-card px-3 py-2.5 text-left hover:bg-raised`)
    .disabled(!workerStateId)
    .attr("title", workerStateId ? "Open agent trace" : "Worker state id unavailable")
    .attr("type", "button");
  return (workerStateId ? button.on("click", options.onNavigate({ kind: "attempt", id: workerStateId })) : button).children(
    h.span.key("target").class("min-w-0").children(
      h.span.key("title").class("block overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-bold text-fg").attr("title", title).children(title),
      h.span.key("path").class("mt-0.5 block overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-path").attr("title", sourcePath).children(sourcePath),
    ),
    h.span.key("result").class("grid min-w-32 grid-cols-3 items-center gap-3 text-right text-[11px]").children(
      h.span.key("outcome").class("text-soft").attr("title", outcomeTitle).children(outcomeLabel),
      h.span.key("delta").class(reportDelta > 0 ? "text-up" : "text-dim").children(pendingReport ? "-" : delta(reportDelta)),
      h.span.key("ago").class("text-dim").children(ago(report.createdAt || report.claimedAt)),
    ),
  );
};

/** One epoch's page: its summary and its attempts, with Previous and Next epoch links. */
export const EpochDetailPage = <M>(h: Html.H<M>, options: EpochDetailOptions<M>) => {
  const model = epochDetailModel(options.dashboard, options.runDetails, options.epochId);
  if (!model.found) {
    return h.div.class("grid gap-4").children(
      h.div.key("head").class("flex flex-wrap items-center gap-3").children(
        BackToRun(h, options).key("back"),
        h.h3.key("title").class("m-0 text-lg font-bold text-fg").children(model.epochTitle),
      ),
      EpochPlaceholder(h, options).key("placeholder"),
    );
  }
  const { activeClaims, attempts, nextEpoch, previousEpoch, reports, targets } = model;
  const exactCount = reportCountsForReports(reports).exact;
  const improvementCount = reports.filter((report) => reportOutcome(report) === "improvement_banked" || reportResult(report) === "improved").length;
  const admittedCount = targets.filter((target) => text(target.epochTargetStatus) === "admitted").length;
  const epochSummary = asArray(options.dashboard?.epochs)
    .map(asObject)
    .find((epoch) => text(epoch.epochId) === options.epochId || text(epoch.id) === options.epochId);
  const queueSizeValue = epochSummary?.remaining ?? epochSummary?.available ?? admittedCount;
  const previous = Button(h, {
    disabled: !previousEpoch,
    icon: ChevronLeft(h, { size: 13 }),
    onClick: previousEpoch ? options.onNavigate({ kind: "epoch", id: previousEpoch.id }) : undefined,
    title: previousEpoch ? `Open ${previousEpoch.label}` : "No earlier epoch",
    type: "button",
    children: "Previous",
  });
  const next = Button(h, {
    disabled: !nextEpoch,
    icon: ChevronRight(h, { size: 13 }),
    onClick: nextEpoch ? options.onNavigate({ kind: "epoch", id: nextEpoch.id }) : undefined,
    title: nextEpoch ? `Open ${nextEpoch.label}` : "No later epoch",
    type: "button",
    children: "Next",
  });
  return h.div.class("grid gap-4").children(
    h.div.key("head").class("flex flex-wrap items-center justify-between gap-3").children(
      h.div.key("title").class("flex min-w-0 flex-wrap items-center gap-3").children(
        BackToRun(h, options).key("back"),
        h.h3.key("heading").class("m-0 text-lg font-bold text-fg").children(model.epochTitle),
      ),
      h.div.key("nav").class("flex items-center gap-2").children(previous.key("previous"), next.key("next")),
    ),
    PanelSection(h, {
      children: [
        PanelTitle(h, { children: "Epoch Summary" }).key("title"),
        h.div.key("stats").class("grid grid-cols-2 gap-2 @[760px]:grid-cols-3 @[1040px]:grid-cols-6").children(
          StatCard(h, { label: "Worker states", value: num(reports.length) }).key("states"),
          StatCard(h, { label: "Exact", tone: exactCount > 0 ? "text-up" : "text-soft", value: num(exactCount) }).key("exact"),
          StatCard(h, { label: "Improvements", tone: improvementCount > 0 ? "text-up" : "text-soft", value: num(improvementCount) }).key("improvements"),
          StatCard(h, { label: "Active", tone: activeClaims.length > 0 ? "text-warn" : "text-soft", value: num(activeClaims.length) }).key("active"),
          StatCard(h, { label: "Admitted targets", value: num(admittedCount) }).key("admitted"),
          StatCard(h, { label: "Queue size", value: num(queueSizeValue) }).key("queue"),
        ),
      ],
    }).key("summary"),
    PanelSection(h, {
      children: [
        PanelTitle(h, { children: "Attempts" }).key("title"),
        attempts.length > 0
          ? h.div.key("attempts").class("grid gap-2").children(attempts.map((report, index) => AttemptButton(h, options, report).key(workerStateKey(report) || `${text(report.claimId)}-${index}`)))
          : h.div.key("empty").class("border border-dashed border-line2 bg-card p-4 text-sm text-dim").children("No worker states were recorded for this epoch."),
      ],
    }).key("attempts"),
  );
};
