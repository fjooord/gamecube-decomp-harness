// generated from src/pages/workspace/harness/subphases/run/components/work-tables/_components/placeholder-rows.tsx@d82d4b36f365787fa31d39b78add8ce84c156912d6b295917542a4c9fa15e9ed
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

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

// A React attribute value: null, undefined and booleans leave the attribute out.
const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

export const PlaceholderRows = <M>(h: Html.H<M>, {
  columns,
  count,
  rhythm,
  startIndex = 0,
}: {
  columns: number;
  count: number;
  rhythm: "match" | "queue";
  startIndex?: number;
}) => {
  if (count <= 0) return null;
  return (
    [viewChild(Array.from({ length: count }, (_, index) => {
        const alt = (startIndex + index) % 2 === 1 && rhythm === "match" ? "entry-alt" : "";
        return (
          h.tr.attr("aria-hidden", viewAria(true) as Html.Attributes["aria-hidden"]).class(`placeholder-row ${rhythm === "queue" ? "row-rhythm-2" : "row-rhythm-1"} ${alt}`).key(String(`placeholder-${index}`)).children(h.td.attr("colspan", viewAttr(columns)))
        );
      }))].flat()
  );
}
