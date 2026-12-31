/**
 * The run's three work tables: confirmed and tentative results, and the
 * current epoch's active claims and queue. A component: it owns each
 * table's page and result group. The App owns the work mode (React:
 * setWorkMode), so a tab click asks for it with RequestedWorkMode.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Button, LabelWithUnverified, StackCell, UNVERIFIED_TONE } from "@/components/primitives";
import { DashboardValue, WorkModeSchema } from "@/domain/values";
import { ArrowRight } from "@/icons";
import { asObject, type Dashboard, type JsonObject, num, pct, scoreOrPercent, scorePairLooksPercent, signedWhole, text } from "@/lib/format";
import { doneWithUnverifiedLabel, unverifiedRunTargets } from "@/lib/verification";
import { activeRuntime, activityAttemptLabel, activityScoreCompact, baselineScoreCompact, latestActivity } from "@/lib/workerActivity";
import { activeWorkPageSize, epochWorkPageSize, improvedPageSize } from "./_lib/constants";
import {
  confirmedBreakageRows,
  confirmedImprovementRows,
  confirmedMatchRows,
  confirmedRows,
  deltaColumnLabel,
  deltaColumnTitle,
  improvedEmptyText,
  reportRows,
  rowDelta,
  rowDeltaClass,
  rowDeltaTitle,
  rowItem,
  rowPath,
  rowScore,
  rowUpstreamState,
  tentativeImprovementRows,
  tentativeMatchRows,
  tentativeRows,
} from "./_lib/improvements";
import { queueRows, queueRowStatus } from "./_lib/queue";
import type { ImprovedMode, ImprovedResultMode, WorkMode } from "./_lib/types";

const WorkTablesProps = Schema.Struct({
  dashboard: Schema.NullOr(DashboardValue),
  workMode: WorkModeSchema,
});
type WorkTablesProps = typeof WorkTablesProps.Type;

const ImprovedResultModeSchema = Schema.Literals(["matches", "improvements", "breakages"]);
const ImprovedModeSchema = Schema.Literals(["confirmed", "tentative"]);

const ImprovedTableState = Schema.Struct({ page: Schema.Number, resultMode: ImprovedResultModeSchema });

const WorkTablesModel = Schema.Struct({
  confirmed: ImprovedTableState,
  tentative: ImprovedTableState,
  workPage: Schema.Number,
});
type WorkTablesModel = typeof WorkTablesModel.Type;

const WorkTablesMessage = UiSchema.TaggedEnum({
  ClickedImprovedPrevious: { table: ImprovedModeSchema },
  ClickedImprovedNext: { table: ImprovedModeSchema },
  ClickedResultGroup: { table: ImprovedModeSchema, resultMode: ImprovedResultModeSchema },
  ClickedWorkPrevious: {},
  ClickedWorkNext: {},
  ClickedWorkTab: { mode: WorkModeSchema },
  ClickedAgentRow: { workerStateId: Schema.String },
});
type WorkTablesMessage = typeof WorkTablesMessage.Type;

export const WorkTablesEvents = UiSchema.TaggedEnum({
  RequestedWorkMode: { mode: WorkModeSchema },
  /** The reader picked a worker state to inspect (React: onSelectAgent). */
  SelectedAgent: { workerStateId: Schema.String },
});
export type WorkTablesEvents = typeof WorkTablesEvents.Type;

const WorkTablesDef = Html.component({
  name: "WorkTables",
  props: WorkTablesProps,
  model: WorkTablesModel,
  message: WorkTablesMessage,
  events: WorkTablesEvents,
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function scorePart(value: unknown): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed.toFixed(2) : "";
}

function displayScore(value: unknown, percent: boolean): string {
  return percent && Number(value) === 100 ? "100%" : scoreOrPercent(value, percent);
}

interface ScoreDeltaParts {
  after: string;
  before: string;
  delta: string;
  tone: string;
}

function scoreDeltaParts(entry: JsonObject): ScoreDeltaParts | null {
  const before = scorePart(entry.fromPercent);
  const after = scorePart(entry.toPercent);
  if (before && after) {
    const improvement = Number(entry.toPercent) - Number(entry.fromPercent);
    const deltaLabel = Number.isFinite(improvement) ? `${improvement >= 0 ? "+" : ""}${improvement.toFixed(2)}` : "";
    const tone = improvement > 0 ? "text-up" : improvement < 0 ? "text-down" : "text-dim";
    return { after, before, delta: deltaLabel, tone };
  }
  const oldScore = Number(entry.oldScore);
  const newScore = Number(entry.newScore);
  if (!Number.isFinite(oldScore) || !Number.isFinite(newScore)) return null;
  const percent = scorePairLooksPercent(entry.oldScore, entry.newScore, entry.totalDelta);
  return {
    after: displayScore(entry.newScore, percent),
    before: displayScore(entry.oldScore, percent),
    delta: entry.bytesDelta == null ? rowDelta(entry) : `${signedWhole(entry.bytesDelta)}b`,
    tone: rowDeltaClass(entry),
  };
}

function scoreTitle(entry: JsonObject): string {
  const parts = scoreDeltaParts(entry);
  if (!parts) return rowScore(entry);
  return `${parts.before} -> ${parts.after}${parts.delta ? ` (${parts.delta})` : ""}`;
}

function itemTitle(entry: JsonObject, mode: ImprovedMode): string {
  const state = mode === "confirmed" ? `\nUpstream state: ${rowUpstreamState(entry)}` : "";
  return `${rowItem(entry)}\nScore: ${scoreTitle(entry)}${state}`;
}

const pageCount = (rows: number, size: number) => Math.max(1, Math.ceil(rows / size));
const improvedRowCount = (dashboard: Dashboard | null, table: ImprovedMode, resultMode: ImprovedResultMode) =>
  reportRows(dashboard, table, resultMode).length;
const workRowCount = (dashboard: Dashboard | null, mode: WorkMode) =>
  mode === "epoch" ? queueRows(dashboard).length : (dashboard?.activeFiles || []).length;
const workPageSize = (mode: WorkMode) => (mode === "active" ? activeWorkPageSize : epochWorkPageSize);

// ---------------------------------------------------------------------------
// View pieces
// ---------------------------------------------------------------------------

export const tableGrid = "grid items-start border-b border-line min-[1180px]:grid-cols-3";
export const panel = "h-full border-b border-line p-3 min-[1180px]:border-r min-[1180px]:border-b-0";
export const tableHead = "mb-2 grid min-h-7 grid-cols-[minmax(0,1fr)_auto] items-center gap-2";
export const heading = "min-w-0 truncate text-[13px] font-semibold uppercase tracking-[0.08em] text-soft";
export const TabButton = <M>(h: Html.H<M>, { active, className, label, onClick }: { readonly active: boolean; readonly className: string; readonly label: string; readonly onClick: M }) =>
  h.button
    .attr("aria-selected", String(active) as "true" | "false")
    .class(`min-h-7 border px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] ${active ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"} ${className}`)
    .on("click", onClick)
    .attr("role", "tab")
    .attr("type", "button")
    .children(label);

export const PlaceholderRows = <M>(h: Html.H<M>, { columns, count, rhythm, startIndex = 0 }: { readonly columns: number; readonly count: number; readonly rhythm: "match" | "queue"; readonly startIndex?: number }) =>
  count <= 0
    ? []
    : Array.from({ length: count }, (_, index) => {
      const alt = (startIndex + index) % 2 === 1 && rhythm === "match" ? "entry-alt" : "";
      return h.tr
        .key(`placeholder-${index}`)
        .attr("aria-hidden", "true")
        .class(`placeholder-row ${rhythm === "queue" ? "row-rhythm-2" : "row-rhythm-1"} ${alt}`)
        .children(h.td.attr("colspan", String(columns)));
    });

export const Pager = <M>(h: Html.H<M>, { className, next, nextDisabled, page, pages, previous }: {
  readonly className: string;
  readonly next: M;
  readonly nextDisabled: boolean;
  readonly page: number;
  readonly pages: number;
  readonly previous: M;
}) =>
  h.div.class(className).children(
    Button(h, { className: "min-w-12 px-2 py-0.5", disabled: page === 0, onClick: previous, type: "button", children: "Prev" }).key("previous"),
    h.span.key("page").class("min-w-12 text-center leading-7 text-dim").children(`${page + 1}/${pages}`),
    Button(h, { className: "min-w-12 px-2 py-0.5", disabled: nextDisabled, onClick: next, type: "button", children: "Next" }).key("next"),
  );

/** A row that opens its agent trace on a click, Enter or Space (React: role="button" with onClick and onKeyDown). */
const SelectableRow = (h: Html.H<WorkTablesMessage>, className: string, label: string, workerStateId: string) => {
  const row = h.tr;
  if (!workerStateId) return row.class(className);
  const selected = WorkTablesMessage.ClickedAgentRow({ workerStateId });
  return row
    .attr("aria-label", label)
    .class(`${className} cursor-pointer hover:bg-raised`)
    .on("click", selected)
    .on("keydown", ({ key: pressed }) => (pressed === "Enter" || pressed === " " ? selected : undefined), { preventDefault: true })
    .attr("role", "button")
    .attr("tabindex", "0")
    .attr("title", "Open agent trace");
};

const ScoreCell = WorkTablesDef.fragment((h, entry: JsonObject, breakage: boolean) => {
  const parts = scoreDeltaParts(entry);
  if (!parts) return h.span.class(breakage ? "text-down" : "text-up").children(rowScore(entry));
  const wideScore = breakage || parts.before.includes("%") || parts.after.includes("%") || parts.delta.includes(" ");
  const gridColumns = wideScore ? "grid-cols-[8ch_12px_8ch_9ch]" : "grid-cols-[6ch_12px_6ch_7ch]";
  return h.span.class(`inline-grid max-w-full ${gridColumns} items-center gap-0.5 tabular-nums`).children(
    h.span.key("before").class("text-right text-soft").children(parts.before),
    ArrowRight(h, { className: "justify-self-center text-faint", size: 11 }).key("arrow"),
    h.span.key("after").class(`text-right ${breakage ? "text-down" : "text-up"}`).children(parts.after),
    h.span.key("delta").class(`pl-1 text-left text-[10px] ${breakage ? "text-down" : parts.tone}`).children(parts.delta),
  );
});

const ImprovedTable = WorkTablesDef.fragment((h, model: WorkTablesModel, mode: ImprovedMode) => {
  const dashboard = h.props.dashboard;
  const { page, resultMode } = model[mode];
  const rows = reportRows(dashboard, mode, resultMode);
  const pages = pageCount(rows.length, improvedPageSize);
  const safePage = Math.min(page, pages - 1);
  const visible = rows.slice(safePage * improvedPageSize, safePage * improvedPageSize + improvedPageSize);
  const placeholderCount = improvedPageSize - visible.length - (visible.length === 0 ? 1 : 0);
  const totalCount = mode === "confirmed" ? confirmedRows(dashboard).length : tentativeRows(dashboard).length;
  const matchCount = mode === "confirmed" ? confirmedMatchRows(dashboard).length : tentativeMatchRows(dashboard).length;
  const improvementCount = mode === "confirmed" ? confirmedImprovementRows(dashboard).length : tentativeImprovementRows(dashboard).length;
  const breakageCount = mode === "confirmed" ? confirmedBreakageRows(dashboard).length : 0;
  const title = mode === "confirmed" ? "Confirmed" : "Tentative";
  const tentativeMode = mode === "tentative";
  const baselineUnavailable = mode === "confirmed" && dashboard?.scoreTiers?.confirmed.comparisonStatus === "baseline_unavailable";
  const columns = tentativeMode ? 2 : 3;
  // Steering-gated games: run targets at 100% the gate could not verify sit next to this run's done count.
  const unverifiedCount = tentativeMode ? unverifiedRunTargets(dashboard?.runSummary) : null;
  const groupTab = (group: ImprovedResultMode, label: string, className: string) =>
    TabButton(h, {
      active: resultMode === group,
      className,
      label,
      onClick: WorkTablesMessage.ClickedResultGroup({ table: mode, resultMode: group }),
    }).key(group);
  return h.section.class(panel).children(
    h.div.key("head").class(tableHead).children(
      h.div.key("title").class("flex min-w-0 items-center gap-[var(--ds-space-2,calc(var(--spacing)*2))]").children(
        h.h2.key("heading").class(heading).children(`${title} (${num(totalCount)})`),
        unverifiedCount
          ? h.span
            .key("unverified")
            .class(`min-w-0 shrink truncate text-[length:var(--ds-font-size-ui-2xs,var(--text-xs))] ${UNVERIFIED_TONE}`)
            .attr("title", "Done: this run's exact matches. 100% but unverified: run targets whose code reaches 100% but the steering gate could not verify; claimable, not counted as done.")
            .children(doneWithUnverifiedLabel(matchCount, unverifiedCount))
          : null,
      ),
      Pager(h, {
        className: "flex min-h-7 items-center justify-end gap-2",
        next: WorkTablesMessage.ClickedImprovedNext({ table: mode }),
        nextDisabled: safePage >= pages - 1 || rows.length === 0,
        page: safePage,
        pages,
        previous: WorkTablesMessage.ClickedImprovedPrevious({ table: mode }),
      }).key("pager"),
    ),
    h.div.key("body").class("overflow-hidden border border-line bg-inset").children(
      baselineUnavailable
        ? h.div.key("baseline").class("border-b border-down/40 bg-down/10 px-3 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-down").children("Upstream baseline unavailable")
        : null,
      h.div
        .key("groups")
        .class(`grid min-h-9 ${tentativeMode ? "grid-cols-2" : "grid-cols-3"} border-b border-line bg-inset`)
        .attr("role", "tablist")
        .attr("aria-label", `${title} result groups`)
        .children(
          groupTab("matches", `Matches (${num(matchCount)})`, "flex w-full min-w-0 items-center justify-center border-0 border-r border-line"),
          groupTab("improvements", `Improvements (${num(improvementCount)})`, "flex w-full min-w-0 items-center justify-center border-0"),
          !tentativeMode
            ? groupTab("breakages", `Breakages (${num(breakageCount)})`, "flex w-full min-w-0 items-center justify-center border-0 border-l border-line text-down")
            : null,
        ),
      h.div.key("scroll").class("overflow-auto").children(
        h.table.children(
          h.colgroup.key("cols").children(
            tentativeMode
              ? [h.col.key("symbol").class("w-[30%]"), h.col.key("score").class("w-[70%]")]
              : [h.col.key("symbol").class("w-[27%]"), h.col.key("score").class("w-[50%]"), h.col.key("state").class("w-[23%]")],
          ),
          h.thead.key("head").children(
            h.tr.children(
              h.th.key("symbol").class("text-left").children("Symbol"),
              h.th.key("score").class("text-center").attr("title", deltaColumnTitle(mode)).children(deltaColumnLabel(mode)),
              !tentativeMode ? h.th.key("upstream").class("text-right").children("Vs Upstream") : null,
            ),
          ),
          h.tbody.key("body").children(
            visible.map((entry, index) => {
              const workerStateId = tentativeMode ? text(entry.workerStateId) : "";
              return SelectableRow(h, "row-rhythm-1", `Open agent trace for ${rowItem(entry)}`, workerStateId).key(`${rowPath(entry)}-${rowItem(entry)}-${index}`).children(
                h.td.key("item").attr("title", itemTitle(entry, mode)).children(rowItem(entry)),
                tentativeMode
                  ? h.td.key("score").class("text-center").attr("title", rowDeltaTitle(entry)).children(ScoreCell(h, entry, false))
                  : h.td.key("score").class("text-center").children(ScoreCell(h, entry, resultMode === "breakages")),
                !tentativeMode
                  ? h.td.key("upstream").class(`text-right ${resultMode === "breakages" ? "text-down" : "text-soft"}`).children(rowUpstreamState(entry))
                  : null,
              );
            }),
            visible.length === 0
              ? h.tr.key("empty").class("row-rhythm-1").children(
                h.td.class("text-dim").attr("colspan", String(columns)).children(improvedEmptyText(dashboard, mode, resultMode)),
              )
              : null,
            PlaceholderRows(h, { columns, count: placeholderCount, rhythm: "match" }),
          ),
        ),
      ),
    ),
  );
});

const ActiveRows = WorkTablesDef.fragment((h, rows: ReadonlyArray<JsonObject>) =>
  rows.map((file, index) => {
    const timing = activeRuntime(file.claimedAt || file.heartbeatAt, file.ttl);
    const alt = index % 2 === 1 ? "entry-alt" : "";
    const { activity, lastEvent } = latestActivity(file);
    const score = activityScoreCompact(asObject(activity.lastScore));
    const target = asObject(file.target);
    const baselineScore = baselineScoreCompact(asObject(file.baseline), file.fuzzy ?? target.fuzzy);
    const shown = score.text ? score : baselineScore;
    const fileTitle = text(file.sourcePath) || text(file.unit) || text(file.symbol);
    const eventSummary = text(lastEvent.summary, "Waiting for runner activity");
    const scoreTitleText = shown.text ? `${eventSummary} - ${shown.text}` : eventSummary;
    return SelectableRow(h, `row-rhythm-1 ${alt}`, `Open agent trace for ${text(file.symbol, "worker")}`, text(file.workerStateId)).key(`${text(file.claimId)}-${text(file.symbol)}`).children(
      h.td.key("symbol").class("max-w-0").attr("title", fileTitle).children(
        LabelWithUnverified(h, { className: "whitespace-nowrap text-fg", label: text(file.symbol, "-"), row: file }),
      ),
      h.td.key("attempt").class("w-20 text-right text-dim").attr("title", eventSummary).children(activityAttemptLabel(activity, lastEvent)),
      h.td.key("score").class(`w-[150px] text-right ${shown.improved ? "text-up" : "text-soft"}`).attr("title", scoreTitleText).children(
        shown.text
          ? h.span.class("inline-flex items-center justify-end gap-1.5 tabular-nums").children(
            h.span.key("before").children(shown.before),
            ArrowRight(h, { className: "text-dim", size: 12 }).key("arrow"),
            h.span.key("after").children(shown.after),
          )
          : "waiting",
      ),
      h.td.key("elapsed").class("w-24 text-right text-dim").attr("title", timing.secondary).children(timing.primary),
    );
  })
);

const EpochRows = WorkTablesDef.fragment((h, rows: ReadonlyArray<JsonObject>) =>
  rows.map((file) => {
    // Readiness rows (deferred, blocked) show what they wait on instead of the path.
    const waitingOn = text(file.readinessStatus) ? text(file.reason) : "";
    return h.tr.key(`${text(file.epochTargetId)}-${text(file.symbol)}`).class("row-rhythm-2").children(
      h.td.key("symbol").attr("title", [text(file.sourcePath) || text(file.unit) || text(file.symbol), waitingOn].filter(Boolean).join("\n")).children(
        StackCell(h, {
          primary: LabelWithUnverified(h, { label: text(file.symbol, "-"), row: file }),
          secondary: waitingOn || text(file.sourcePath) || text(file.unit),
        }),
      ),
      h.td.key("fuzzy").class("w-[92px] text-right").children(pct(file.fuzzy)),
      h.td.key("status").class("w-32 text-right").attr("title", text(file.reason) || text(file.targetStatus) || text(file.epochTargetStatus)).children(
        StackCell(h, { primary: queueRowStatus(file) }),
      ),
    );
  })
);

const WorkStatusTable = WorkTablesDef.fragment((h, model: WorkTablesModel) => {
  const dashboard = h.props.dashboard;
  const mode = h.props.workMode;
  const activeFiles = dashboard?.activeFiles || [];
  const epochFiles = queueRows(dashboard);
  const activeMode = mode === "active";
  const pageSize = workPageSize(mode);
  const allRows = mode === "epoch" ? epochFiles : activeFiles;
  const pages = pageCount(allRows.length, pageSize);
  const safePage = Math.min(model.workPage, pages - 1);
  const rows = allRows.slice(safePage * pageSize, safePage * pageSize + pageSize).map(asObject);
  const emptyText = mode === "epoch" ? "No admitted epoch targets right now" : "No active claims right now";
  const columns = activeMode ? 4 : 3;
  const placeholderCount = pageSize - rows.length - (rows.length === 0 ? 1 : 0);
  return h.section.class("h-full p-3").children(
    h.div.key("head").class(tableHead).children(
      h.h2.key("heading").class(heading).children("Current Epoch"),
      Pager(h, {
        className: "flex min-h-7 items-center gap-2",
        next: WorkTablesMessage.ClickedWorkNext(),
        nextDisabled: safePage >= pages - 1 || allRows.length === 0,
        page: safePage,
        pages,
        previous: WorkTablesMessage.ClickedWorkPrevious(),
      }).key("pager"),
    ),
    h.div.key("body").class("overflow-hidden border border-line bg-inset").children(
      h.div.key("tabs").class("grid min-h-9 grid-cols-2 border-b border-line bg-inset").attr("role", "tablist").attr("aria-label", "Current epoch work status").children(
        TabButton(h, {
          active: mode === "active",
          className: "flex w-full min-w-0 items-center justify-center border-0 border-r border-line",
          label: `Active (${num(activeFiles.length)})`,
          onClick: WorkTablesMessage.ClickedWorkTab({ mode: "active" }),
        }).key("active"),
        TabButton(h, {
          active: mode === "epoch",
          className: "flex w-full min-w-0 items-center justify-center border-0",
          label: `Queue (${num(epochFiles.length)})`,
          onClick: WorkTablesMessage.ClickedWorkTab({ mode: "epoch" }),
        }).key("epoch"),
      ),
      h.div.key("scroll").class("overflow-auto").children(
        h.table.class(activeMode ? "active-table" : "").children(
          h.thead.key("head").children(
            activeMode
              ? h.tr.key("active").children(
                h.th.key("symbol").children("Symbol"),
                h.th.key("attempt").class("w-20 text-right").children("Attempt"),
                h.th.key("score").class("w-[150px] text-right").children("Score"),
                h.th.key("elapsed").class("w-24 text-right").attr("title", "Elapsed worker claim time. Hover a row value for remaining time.").children("Elapsed"),
              )
              : h.tr.key("epoch").children(
                h.th.key("symbol").children("Symbol"),
                h.th.key("fuzzy").class("w-[92px] text-right").children("Fuzzy"),
                h.th.key("status").class("w-32 text-right").children("Status"),
              ),
          ),
          h.tbody.key("body").children(
            activeMode ? ActiveRows(h, rows) : EpochRows(h, rows),
            rows.length === 0
              ? h.tr.key("empty").class(activeMode ? "row-rhythm-1" : "row-rhythm-2").children(
                h.td.class("text-dim").attr("colspan", String(columns)).children(emptyText),
              )
              : null,
            PlaceholderRows(h, { columns, count: placeholderCount, rhythm: activeMode ? "match" : "queue", startIndex: rows.length || 1 }),
          ),
        ),
      ),
    ),
  );
});

const workTablesView = WorkTablesDef.view((h, model) =>
  h.div.class(tableGrid).children(
    ImprovedTable(h, model, "confirmed").key("confirmed"),
    ImprovedTable(h, model, "tentative").key("tentative"),
    WorkStatusTable(h, model).key("work"),
  )
);

export const WorkTables = WorkTablesDef.make({
  init: () => ({
    confirmed: { page: 0, resultMode: "matches" as const },
    tentative: { page: 0, resultMode: "matches" as const },
    workPage: 0,
  }),
  update: {
    ClickedImprovedPrevious: ($, { table }) => {
      const state = $.model[table];
      const pages = pageCount(improvedRowCount($.props.dashboard, table, state.resultMode), improvedPageSize);
      const page = Math.max(0, Math.min(state.page, pages - 1) - 1);
      return table === "confirmed"
        ? $.evolve({ confirmed: { page, resultMode: state.resultMode } })
        : $.evolve({ tentative: { page, resultMode: state.resultMode } });
    },
    ClickedImprovedNext: ($, { table }) => {
      const state = $.model[table];
      const pages = pageCount(improvedRowCount($.props.dashboard, table, state.resultMode), improvedPageSize);
      const page = Math.min(state.page, pages - 1) + 1;
      return table === "confirmed"
        ? $.evolve({ confirmed: { page, resultMode: state.resultMode } })
        : $.evolve({ tentative: { page, resultMode: state.resultMode } });
    },
    ClickedResultGroup: ($, { resultMode, table }) =>
      table === "confirmed" ? $.evolve({ confirmed: { page: 0, resultMode } }) : $.evolve({ tentative: { page: 0, resultMode } }),
    ClickedWorkPrevious: ($) => {
      const pages = pageCount(workRowCount($.props.dashboard, $.props.workMode), workPageSize($.props.workMode));
      return $.evolve({ workPage: (page) => Math.max(0, Math.min(page, pages - 1) - 1) });
    },
    ClickedWorkNext: ($) => {
      const pages = pageCount(workRowCount($.props.dashboard, $.props.workMode), workPageSize($.props.workMode));
      return $.evolve({ workPage: (page) => Math.min(page, pages - 1) + 1 });
    },
    ClickedWorkTab: ($, { mode }) => $.evolve({ workPage: 0 }).emit(WorkTablesEvents.RequestedWorkMode({ mode })),
    ClickedAgentRow: ($, { workerStateId }) => $.emit(WorkTablesEvents.SelectedAgent({ workerStateId })),
  },
  view: workTablesView,
});
