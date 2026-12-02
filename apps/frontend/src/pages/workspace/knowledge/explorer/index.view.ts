// generated from src/pages/workspace/knowledge/explorer/index.tsx@13b61c7b197c81b18783bf2fc2b05d539e0e70d02343429cf86d7069c7fc7ccd
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { type KnowledgeSummary } from "../api"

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

export const CountBreakdown = <M>(h: Html.H<M>, { counts }: { counts: Record<string, number> }) => {
  const entries = Object.entries(counts).sort(([left], [right]) => left.localeCompare(right));
  return entries.length ? h.span.class("block truncate text-[10px] text-dim").attr("title", viewAttr(entries.map(([key, value]) => `${key}: ${value}`).join(", "))).children(viewChild(entries.map(([key, value]) => `${key.replaceAll("_", " ")} ${value}`).join(" · "))) : null;
}

export const SummaryStrip = <M>(h: Html.H<M>, { onShowDriftWarnings, summary }: { onShowDriftWarnings: () => M; summary: KnowledgeSummary }) => {
  const items = [
    { label: "Stamped targets", value: `${summary.targets.stamped} / ${summary.targets.total}` },
    { label: "Facts", value: String(summary.facts.total), counts: summary.facts.by_type },
    { label: "Entities", value: String(summary.entities.total), counts: summary.entities.by_kind },
    { label: "Links", value: String(summary.links.total) },
  ];
  return h.section.class("grid shrink-0 grid-cols-2 border-b border-line bg-panel lg:grid-cols-5").attr("aria-label", "Knowledge summary").children(viewChild(items.map((item) => h.div.class("min-w-0 border-r border-line px-3 py-2").key(String(item.label)).children(h.div.class("text-[9px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(item.label)), h.div.class("mt-0.5 font-mono text-sm font-semibold tabular-nums text-fg").children(viewChild(item.value)), viewChild(item.counts ? CountBreakdown(h, { counts: item.counts }) : null)))), h.button.class(`min-w-0 px-3 py-2 text-left hover:bg-raised ${summary.drift.warned_tasks > 0 ? "bg-status-warning-fill text-status-warning" : "text-fg"}`).on("click", onShowDriftWarnings).attr("type", "button").children(h.span.class("block text-[9px] font-bold uppercase tracking-[0.1em] text-dim").children("Drift warnings"), h.span.class("mt-0.5 block font-mono text-sm font-semibold tabular-nums").children(viewChild(summary.drift.warned_tasks)), h.span.class("block truncate text-[10px] text-dim").children(viewChild(summary.drift.released_pending), " pending retry")));
}
