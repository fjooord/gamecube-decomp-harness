// generated from src/components/details-rail/_components/tab-button.tsx@7f07c42341fe3d6db8cc7d0abca1d5e502eefd43c662412ad73c5ce45bcb0f7c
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

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

export const TabButton = <M>(h: Html.H<M>, { active, children, onClick }: { active: boolean; children: View.Input<M>; onClick: () => M }) => {
  return (
    h.button.attr("aria-selected", viewAria(active) as Html.Attributes["aria-selected"]).class(`min-h-8 rounded-none border px-2.5 py-1 text-xs font-bold uppercase ${
        active ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"
      }`).on("click", onClick).attr("role", "tab").attr("type", "button").children(viewChild(children))
  );
}
