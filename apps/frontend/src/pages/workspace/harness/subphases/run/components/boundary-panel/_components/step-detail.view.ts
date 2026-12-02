// generated from src/pages/workspace/harness/subphases/run/components/boundary-panel/_components/step-detail.tsx@4b27046a87cbbb2940c2cb9adccfc2fd82cf8479077b3cc7a5d42515cbd4e6b3
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"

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

export const SectionTitle = <M>(h: Html.H<M>, { children }: { children: View.Input<M> }) => {
  return h.h3.class("m-0 text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(children));
}
