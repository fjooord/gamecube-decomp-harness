// generated from src/pages/workspace/knowledge/tree.tsx@6dc19a342ee1d0b5058c532f348339878894f7d1951e6d13ec97999db23533ea
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { type KnowledgeEntity, type KnowledgeUnitTargets, type SubjectIdentity } from "./api"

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

function badge<M>(h: Html.H<M>, value: number, title: string) {
  return h.span.class("shrink-0 border border-line px-1 text-[9px] tabular-nums text-faint").attr("title", viewAttr(title)).children(viewChild(value));
}

function targetSubject(unit: string, target: KnowledgeUnitTargets["targets"][number]): SubjectIdentity {
  return {
    subjectKind: "target",
    id: target.target_id,
    kind: target.kind,
    stableKey: target.stable_key,
    unit,
    symbol: target.symbol,
    address: target.address,
    identityStatus: "",
  };
}

function entitySubject(entity: Pick<KnowledgeEntity, "id" | "kind" | "locator">): SubjectIdentity {
  return { subjectKind: "entity", id: entity.id, kind: entity.kind, locator: entity.locator, identityStatus: "" };
}

export const TargetRows = <M>(h: Html.H<M>, {
  data,
  onSelectSubject,
  selectedKey,
}: {
  data: KnowledgeUnitTargets;
  onSelectSubject: (subject: SubjectIdentity) => M;
  selectedKey: string | null;
}) => {
  return (
    h.div.class("border-t border-line bg-inset/60").children(viewChild(data.unit_entity ? (
        h.button.class(`flex w-full items-center gap-2 border-l-2 px-2 py-1.5 pl-8 text-left hover:bg-raised ${selectedKey === `entity:${data.unit_entity.locator}` ? "border-l-accent bg-panel" : "border-l-transparent"}`).on("click", () => onSelectSubject(entitySubject({ ...data.unit_entity!, kind: "translation_unit" }))).attr("type", "button").children(h.span.class("min-w-0 flex-1 truncate text-[11px] font-semibold text-soft").children("Unit record"), viewChild(badge(h, data.unit_entity.fact_count, "Facts")))
      ) : null), viewChild(data.targets.map((target) => {
        const key = `target:${target.stable_key}`;
        return (
          h.button.class(`flex w-full items-start gap-2 border-l-2 px-2 py-1.5 pl-8 text-left hover:bg-raised ${selectedKey === key ? "border-l-accent bg-panel" : "border-l-transparent"}`).key(String(target.target_id)).on("click", () => onSelectSubject(targetSubject(data.unit, target))).attr("type", "button").children(h.span.class("min-w-0 flex-1").children(h.span.class("flex items-center gap-1.5").children(h.span.class("truncate font-mono text-[11px] text-soft").attr("title", viewAttr(target.symbol ?? target.stable_key)).children(viewChild(target.symbol ?? target.stable_key)), viewChild(target.has_inferred_name ? h.span.class("h-1.5 w-1.5 shrink-0 rounded-full bg-warn").attr("title", "Has inferred name") : null)), h.span.class("mt-0.5 flex flex-wrap items-center gap-1.5 text-[9px] text-dim").children(h.span.class("status-tag").children(viewChild(target.kind.replace(/_/g, " "))), h.span.class("tabular-nums").children(viewChild(target.match_pct === null ? "-" : `${target.match_pct}%`)))), viewChild(badge(h, target.fact_count, "Facts")))
        );
      })), viewChild(data.targets.length === 0 && !data.unit_entity ? h.div.class("px-8 py-2 text-[11px] text-dim").children("No records in this unit.") : null))
  );
}
