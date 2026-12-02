// generated from src/pages/workspace/standards/_components/shared/lists.tsx@8c60df6ed617269626eb52acafc32be93387bd492c815d56d09dc0dfd7e0b365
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

export const DescriptionBullets = <M>(h: Html.H<M>, { items }: { items: string[] }) => {
  if (items.length === 0) return null;
  return (
    h.ul.attr("aria-label", "Description").class("example-description-list").children(viewChild(items.map((item, index) => (
        h.li.key(String(`${item.slice(0, 48)}-${index}`)).children(h.span.attr("aria-hidden", "true").class("example-description-bullet").children("•"), h.span.class("example-description-text").children(viewChild(item)))
      ))))
  );
}

export const StandardSummaryList = <M>(h: Html.H<M>, { items }: { items: string[] }) => {
  if (items.length === 0) return null;
  return (
    h.ul.attr("aria-label", "Summary").class("standard-summary-list").children(viewChild(items.map((item, index) => (
        h.li.key(String(`${item.slice(0, 48)}-${index}`)).children(h.span.attr("aria-hidden", "true").class("standard-summary-bullet").children("•"), h.span.class("standard-summary-text").children(viewChild(item)))
      ))))
  );
}

export const DoDoNotList = <M>(h: Html.H<M>, { empty, items, label, tone }: { empty: string; items: string[]; label: string; tone: "do" | "do-not" }) => {
  return (
    h.div.class("overflow-hidden border border-line bg-card").children(h.div.class("flex items-center gap-1.5 bg-raised px-3 py-2 text-[11px] font-bold uppercase tracking-[0.12em] text-dim").children(viewChild(label)), viewChild(items.length === 0 ? (
        h.p.class("m-0 px-3 py-3 text-[13px] text-faint").children(viewChild(empty))
      ) : (
        h.ul.class(`standard-description-list standard-description-list-${tone} standard-description-list-divided`).children(viewChild(items.map((item, index) => (
            h.li.key(String(`${item.slice(0, 40)}-${index}`)).children(h.span.attr("aria-hidden", "true").class("standard-description-bullet").children("•"), h.span.class("standard-description-text").children(viewChild(item)))
          ))))
      )))
  );
}
