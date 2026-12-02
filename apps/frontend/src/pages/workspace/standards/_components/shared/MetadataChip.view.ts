// generated from src/pages/workspace/standards/_components/shared/MetadataChip.tsx@fd4a178c2c5efc932aeb11be811145148994b86536e00d0eec81148fabd9c606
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

export const MetadataChip = <M>(h: Html.H<M>, { label, value }: { label?: string; value?: string | number | boolean | null }) => {
  if (value === undefined || value === null || value === "") return null;
  return (
    h.span.class("inline-flex min-h-[22px] max-w-full items-center gap-1.5 border border-line bg-card px-1.5 py-px text-[10px] leading-snug").attr("title", viewAttr(String(value))).children(viewChild(label ? h.span.class("uppercase tracking-[0.06em] text-faint").children(viewChild(label)) : null), h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-soft").children(viewChild(String(value))))
  );
}
