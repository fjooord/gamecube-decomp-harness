// generated from src/pages/workspace/style/_components/StyleSlider.tsx@c296fedb7ab28822918acb0256fe8708a67c7ba69d542eeac569c99306bc3a02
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

export const StyleSlider = <M>(h: Html.H<M>, {
  label,
  max,
  min,
  onChange,
  step,
  value,
  valueLabel,
}: {
  label: string;
  max: number;
  min: number;
  onChange: (value: number) => M;
  step: number;
  value: number;
  valueLabel: string;
}) => {
  return (
    h.label.class("block text-[10px] uppercase tracking-[0.08em] text-dim").children(h.span.class("flex items-center justify-between gap-3").children(h.span.children(viewChild(label)), h.span.class("text-[11px] normal-case tracking-normal text-soft").children(viewChild(valueLabel))), h.input.class("style-range mt-2").attr("max", viewAttr(max)).attr("min", viewAttr(min)).on("input", ({ value }) => onChange(Number(value))).attr("step", viewAttr(step)).attr("type", "range").value(viewAttr(value) ?? ""))
  );
}
