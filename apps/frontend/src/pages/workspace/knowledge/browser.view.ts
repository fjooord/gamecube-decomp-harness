// generated from src/pages/workspace/knowledge/browser.tsx@497022c138f70164302d967a42ed4cba7450f71d0e808e2c7e30461e2475cf9e
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import "./browser.css"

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

export const Notice = <M>(h: Html.H<M>, {children, error=false}: {children: View.Input<M>; error?: boolean}) => {
  return h.div.class(`kb-notice ${error ? "is-error" : ""}`).attr("role", viewAttr(error ? "alert" : "status") as Html.Attributes["role"]).children(viewChild(children));
}
