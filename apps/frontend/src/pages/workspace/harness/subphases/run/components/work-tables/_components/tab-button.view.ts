// generated from src/pages/workspace/harness/subphases/run/components/work-tables/_components/tab-button.tsx@7c844d8b41300468c6ed1ec36881ba11f47685039bdea72edc6f8aa7f0b38a26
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

export const TabButton = <M>(h: Html.H<M>, {
  active,
  children,
  className = "",
  onClick,
}: {
  active: boolean;
  children: View.Input<M>;
  className?: string;
  onClick: () => M;
}) => {
  return (
    h.button.attr("aria-selected", viewAria(active) as Html.Attributes["aria-selected"]).class(`min-h-7 border px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] ${active ? "border-line2 bg-raised text-fg" : "border-line bg-card text-dim hover:border-line2 hover:text-soft"} ${className}`).on("click", onClick).attr("role", "tab").attr("type", "button").children(viewChild(children))
  );
}
