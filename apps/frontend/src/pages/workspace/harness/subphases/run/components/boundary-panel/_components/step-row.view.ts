// generated from src/pages/workspace/harness/subphases/run/components/boundary-panel/_components/step-row.tsx@6c37ddca50a4d21175f5baecfefe83d75b164697fe78c5a2b5f840108f35387f
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { clock } from "@/lib/format"
import { type BoundaryStepRow } from "../_lib/boundary-model"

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

export const StepExpansion = <M>(h: Html.H<M>, { row }: { row: BoundaryStepRow }) => {
  const hasWindow = Boolean(row.startedAt || row.finishedAt);
  if (!row.expansion && !hasWindow) return h.div.class("border-t border-line bg-card px-8 py-2 text-xs text-dim").children("No structured details were reported.");
  return h.div.class("grid gap-2 border-t border-line bg-card px-8 py-2 text-xs").children(viewChild(row.expansion?.errorText ? h.pre.class("m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words border border-down/40 bg-down/5 p-2 text-[11px] text-down").children(viewChild(row.expansion.errorText)) : null), viewChild(hasWindow ? h.div.class("grid grid-cols-[100px_minmax(0,1fr)] gap-2").children(h.span.class("text-dim").children("Window"), h.span.class("break-all text-soft").children(viewChild(row.startedAt ? clock(row.startedAt) : "—"), " → ", viewChild(row.finishedAt ? clock(row.finishedAt) : "—"))) : null), viewChild(row.expansion?.facts.map(([label, value]) => h.div.class("grid grid-cols-[100px_minmax(0,1fr)] gap-2").key(String(label)).children(h.span.class("text-dim").children(viewChild(label)), h.span.class("break-all text-soft").children(viewChild(value))))), viewChild(row.expansion?.sections.map((section) => h.div.class("border border-line bg-panel").key(String(section.label)).children(h.div.class("border-b border-line px-2 py-1 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(section.label)), h.ul.class("m-0 grid gap-1 p-2 text-soft").children(viewChild(section.values.map((value, index) => h.li.class("list-none break-words").key(String(`${index}-${value}`)).children(viewChild(value)))), viewChild(section.remaining ? h.li.class("list-none text-dim").children("…and ", viewChild(section.remaining), " more") : null))))));
}
