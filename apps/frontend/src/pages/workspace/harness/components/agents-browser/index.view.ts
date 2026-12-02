// generated from src/pages/workspace/harness/components/agents-browser/index.tsx@6ed03f95d242ae297b5577419eb6dc12f15cb4023be40cef2127b3ec0d648e9e
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { workerStateKey } from "@/components/details-rail/_components/worker-reports"
import { reportBorderClass, reportFinishLabel, reportOutcomeDescription, reportScoreDelta } from "@/components/details-rail/_lib/worker-reports"
import { ago, asObject, delta, numberValue, text, type JsonObject } from "@/lib/format"

// TODO(port:V-CHILD) HarnessAgentsBrowser: the child <EpochWorkers> is not an E1 view of this file

// A React child as an Effect UI child: a number is text, a boolean renders nothing, and nested lists are flattened.
type ViewFlat<T> = T extends ReadonlyArray<infer U> ? ViewFlat<U> : T
type ViewChild<T> = T extends number ? string : T extends boolean ? undefined : T extends ReadonlyArray<infer U> ? Array<ViewFlat<ViewChild<U>>> : T
const viewChild = <T>(value: T): ViewChild<T> =>
  (Array.isArray(value)
    ? value.flat(Infinity).map(viewChild)
    : typeof value === "number"
    ? String(value)
    : typeof value === "boolean"
    ? undefined
    : value) as ViewChild<T>

// A React attribute value: null, undefined and booleans leave the attribute out.
const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

function targetTitle(report: JsonObject) {
  const target = asObject(report.target);
  return {
    sourcePath: text(report.sourcePath, text(target.sourcePath, text(report.unit, text(target.unit)))),
    symbol: text(report.symbol, text(target.symbol, "worker state")),
  };
}

export const AttemptRow = <M>(h: Html.H<M>, { active, onSelect, report, selected }: { active?: boolean; onSelect: (id: string) => M; report: JsonObject; selected: boolean }) => {
  const id = workerStateKey(report);
  const target = targetTitle(report);
  const fuzzy = numberValue(report.fuzzy ?? asObject(report.target).fuzzy, NaN);
  const outcome = active ? "running" : reportFinishLabel(report);
  return (
    h.button.attr("aria-pressed", viewAria(selected) as Html.Attributes["aria-pressed"]).class(`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 border border-l-[3px] border-line ${active ? "border-l-up" : reportBorderClass(report)} ${selected ? "bg-raised" : "bg-card hover:bg-raised"} px-2 py-1.5 text-left disabled:cursor-default`).disabled(Boolean(!id)).on("click", () => id && onSelect(id)).attr("title", viewAttr(id ? "Inspect agent" : "Worker state id unavailable")).attr("type", "button").children(h.span.class("min-w-0").children(h.span.class("block truncate text-[11px] font-semibold text-fg").children(viewChild(target.symbol)), h.span.class("block truncate text-[10px] text-path").children(viewChild(target.sourcePath || "-"))), h.span.class("grid justify-items-end gap-0.5 text-[10px] text-dim").children(h.span.class(viewAttr(active ? "text-up" : "text-soft")).attr("title", viewAttr(active ? "Active worker state" : reportOutcomeDescription(report))).children(viewChild(outcome)), h.span.class(viewAttr(!active && reportScoreDelta(report) > 0 ? "text-up" : "text-dim")).children(viewChild(active ? (Number.isFinite(fuzzy) ? `${fuzzy.toFixed(3)}%` : "-") : delta(reportScoreDelta(report)))), h.span.children(viewChild(ago(active ? report.heartbeatAt ?? report.claimedAt : report.createdAt)))))
  );
}
