// generated from src/components/details-rail/_components/now-panel.tsx@d0c65afeef43bf8b9b2090895e239fc3fee9124eebbacb30cdc13655a3a73b26
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { clock, text, type JsonObject } from "@/lib/format"
import { Pill } from "../../primitives.view.ts"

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

function recordValue(record: JsonObject, camelKey: string, snakeKey: string = camelKey): unknown {
  return record[camelKey] ?? record[snakeKey];
}

export const ProcessRecord = <M>(h: Html.H<M>, { current, record }: { current?: boolean; record: JsonObject }) => {
  const state = text(record.viewState, text(record.state, record.alive === true ? "running" : "saved"));
  const pid = recordValue(record, "pid");
  const startedAt = recordValue(record, "startedAt", "started_at");
  return (
    h.article.class(`border ${current ? "border-line2 bg-raised" : "border-line bg-card"} p-2`).children(h.div.class("flex items-start justify-between gap-2").children(h.div.class("min-w-0").children(h.div.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs font-semibold text-fg").attr("title", viewAttr(text(record.name, "-"))).children(viewChild(text(record.name, "-"))), h.div.class("mt-0.5 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-dim").attr("title", viewAttr(text(record.path))).children(viewChild(pid ? `pid ${String(pid)}` : "no pid"), viewChild(startedAt ? ` / ${clock(startedAt)}` : ""))), Pill(h, { state: state })))
  );
}

export const Disclosure = <M>(h: Html.H<M>, { children, label }: { children: View.Input<M>; label: string }) => {
  return (
    h.details.class("group border border-line bg-card").children(h.summary.class("cursor-pointer select-none list-none px-2 py-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-dim hover:text-soft").children(viewChild(label)), h.div.class("border-t border-line").children(viewChild(children)))
  );
}
