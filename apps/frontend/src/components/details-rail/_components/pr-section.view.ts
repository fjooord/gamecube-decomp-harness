// generated from src/components/details-rail/_components/pr-section.tsx@bcfa242bb7ba949390bd4b766536fc06292854c92ef71f52a2a7a75e99092253
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { ago, num } from "@/lib/format"
import { prettyStatus } from "@/pages/workspace/_lib/model"
import type { DetailsRailProps } from "../_lib/types"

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

export const PrSection = <M>(h: Html.H<M>, { view }: Pick<DetailsRailProps, "view">) => {
  const counts = new Map<string, number>();
  for (const record of view.prRecords) {
    const status = record.status || "unknown";
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const recentRecords = [...view.prRecords]
    .sort((left, right) => {
      const rightTime = Date.parse(right.prepStartedAt || "");
      const leftTime = Date.parse(left.prepStartedAt || "");
      return (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0);
    })
    .slice(0, 4);
  return (
    h.div.class("grid gap-3 p-3 text-[11px]").children(h.div.class("grid grid-cols-2 gap-2").children(viewChild([...counts.entries()].map(([status, count]) => (
          h.div.class("border border-line bg-card p-2").key(String(status)).children(h.div.class("font-mono text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children(viewChild(prettyStatus(status))), h.div.class("mt-1 text-sm font-semibold text-fg").children(viewChild(num(count))))
        ))), viewChild(Number.isFinite(view.prSummary.upstreamOpen) ? (
          h.div.class("border border-line bg-card p-2").children(h.div.class("font-mono text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children("Upstream open"), h.div.class("mt-1 text-sm font-semibold text-fg").children(viewChild(num(view.prSummary.upstreamOpen))))
        ) : null)), viewChild(recentRecords.length ? (
        h.div.class("grid gap-1.5").children(viewChild(recentRecords.map((record, index) => (
            h.div.class("border border-line bg-card p-2").key(String(`${record.branch}-${record.prNumber}-${index}`)).children(h.div.class("flex items-start justify-between gap-2").children(h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-medium text-soft").attr("title", viewAttr(record.title || record.displayName)).children(viewChild(record.title || record.displayName || record.branch)), h.span.class("shrink-0 uppercase text-dim").children(viewChild(prettyStatus(record.status || "unknown")))), h.div.class("mt-1 text-[10px] text-dim").children(viewChild(record.prNumber ? `PR #${record.prNumber}` : record.branch || "Local record"), viewChild(record.prepStartedAt ? ` · ${ago(record.prepStartedAt)} ago` : "")))
          ))))
      ) : (
        h.div.class("border border-line bg-card p-3 text-dim").children("No PR records yet.")
      )))
  );
}
