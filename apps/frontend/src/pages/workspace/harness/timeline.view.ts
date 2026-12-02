// generated from src/pages/workspace/harness/timeline.tsx@ae31a2a0048a96a68b786f3dbabc894816aa37a404bb0eed1511f63b191e8e5f
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { clock, text } from "@/lib/format"
import { prettyStatus } from "@/pages/workspace/_lib/model"
import type { HarnessBoundaryReadModel } from "@/pages/workspace/_lib/types"
import { EmptyState, InfoRows, PanelSection, PanelTitle } from "../../../components/primitives.view.ts"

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

export const HarnessTimeline = <M>(h: Html.H<M>, { entries }: { entries: HarnessBoundaryReadModel[] }) => {
  return (
    PanelSection(h, { children: [PanelTitle(h, { children: "Epoch and Sync Boundaries" }), viewChild(entries.length === 0 ? EmptyState(h, { children: "No harness boundaries recorded." }) : (
        h.ol.class("m-0 grid list-none gap-3 p-0").children(viewChild([...entries].sort((a, b) => b.identity.order - a.identity.order).map((entry) => (
            h.li.class("border border-line bg-card p-3").key(String(entry.identity.event_id)).children(h.div.class("flex flex-wrap items-center justify-between gap-2").children(h.strong.class("text-sm text-fg").children(viewChild(prettyStatus(entry.kind)), " · ", viewChild(prettyStatus(entry.outcome))), h.time.class("text-xs text-dim").attr("datetime", viewAttr(entry.identity.occurred_at)).children(viewChild(clock(entry.identity.occurred_at)))), h.div.class("mt-2").children(InfoRows(h, { rows: [
                  ["Boundary", entry.identity.event_id],
                  ["Epoch / Sync", [entry.epochId, entry.syncId].filter(Boolean).join(" / ") || "None"],
                  ["Accepted heads", `${text(entry.source.prior_head, "unknown")} → ${text(entry.source.resulting_head, "unknown")}`],
                  ["Evidence freshness", text(entry.evidence.freshness, "Not recorded")],
                  ["Save point", text(entry.evidence.save_point_id, "Not recorded")],
                ] })), viewChild(Object.keys(entry.evidence).length ? h.details.class("mt-2 text-xs text-soft").children(h.summary.class("cursor-pointer").children("Evidence references"), h.pre.class("overflow-auto whitespace-pre-wrap break-words").children(viewChild(JSON.stringify(entry.evidence, null, 2)))) : null), viewChild(entry.recovery ? h.details.class("mt-2 text-xs text-warn").attr("open", "").children(h.summary.children("Recovery"), h.pre.class("overflow-auto whitespace-pre-wrap break-words").children(viewChild(JSON.stringify(entry.recovery, null, 2)))) : null))
          ))))
      ))].flat() })
  );
}
