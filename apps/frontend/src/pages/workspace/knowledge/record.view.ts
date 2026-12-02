// generated from src/pages/workspace/knowledge/record.tsx@8c3a57b6fcb7463d87677dc72081d2084d98592f5bd0ae4c6239a5c3e1ee2ec0
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import type { KnowledgeRecordResponse, SubjectIdentity } from "./api"
import { EmptyState, PanelTitle } from "../../../components/primitives.view.ts"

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

const FACT_ORDER = [
  "purpose",
  "inferred_name",
  "inferred_type",
  "data_flow",
  "state_behavior",
  "game_mapping",
] as const;

interface RecordViewProps<M> {
  error?: string | null;
  loading?: boolean;
  onSelectSubject: (subject: SubjectIdentity) => M;
  record: KnowledgeRecordResponse | null;
}

function subjectLabel(subject: SubjectIdentity): string {
  return subject.subjectKind === "target"
    ? subject.stableKey
    : subject.locator;
}

function confidenceTone(confidence: number): string {
  if (confidence >= 0.9) {
    return "border-status-success-border bg-status-success-fill text-status-success";
  }
  if (confidence >= 0.7) {
    return "border-status-warning-border bg-status-warning-fill text-status-warning";
  }
  return "border-destructive/40 bg-destructive/10 text-destructive";
}

function statusNumber(status: Record<string, unknown> | null, key: string): number | null {
  const value = status?.[key];
  return typeof value === "number" ? value : null;
}

function statusBoolean(status: Record<string, unknown> | null, key: string): boolean | null {
  const value = status?.[key];
  return typeof value === "boolean" ? value : null;
}

export const KindPill = <M>(h: Html.H<M>, { kind }: { kind: string }) => {
  return (
    h.span.class("inline-flex border border-line2 bg-raised px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-[0.08em] text-dim").children(viewChild(kind.replaceAll("_", " ")))
  );
}

export const FactCard = <M>(h: Html.H<M>, { fact, type }: { fact: KnowledgeRecordResponse["facts"][string]; type: string }) => {
  if (!fact) return null;
  const value = type === "inferred_name" ? `guess: ${fact.value}` : fact.value;
  return (
    h.article.class("border border-line bg-card p-3").children(h.div.class("flex items-start justify-between gap-3").children(h.div.class("text-[10px] font-bold uppercase tracking-[0.1em] text-dim").children(viewChild(type.replaceAll("_", " "))), h.span.class(`shrink-0 border px-1.5 py-0.5 font-mono text-[10px] ${confidenceTone(fact.confidence)}`).children(viewChild(Math.round(fact.confidence * 100)), "%")), h.div.class("mt-2 whitespace-pre-wrap break-words text-[13px] leading-5 text-fg").children(viewChild(value)), viewChild(fact.rationale ? h.p.class("m-0 mt-2 text-xs leading-5 text-dim").children(viewChild(fact.rationale)) : null), viewChild(fact.evidence.length > 0 ? (
        h.div.class("mt-2 flex flex-wrap gap-1.5").attr("aria-label", "Evidence").children(viewChild(fact.evidence.map((evidence) => (
            h.button.class("max-w-full border border-line bg-panel px-1.5 py-1 text-left text-[10px] text-soft hover:border-line2 hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-up").key(String(evidence.id)).on("click", () => void navigator.clipboard?.writeText(evidence.locator)).attr("title", viewAttr(`${evidence.why}\nClick to copy locator`)).attr("type", "button").children(h.span.class("font-bold uppercase text-dim").children(viewChild(evidence.kind)), " ", h.span.class("break-all font-mono").children(viewChild(evidence.locator)))
          ))))
      ) : null))
  );
}

export const LinkSection = <M>(h: Html.H<M>, {
  direction,
  links,
  onSelectSubject,
}: {
  direction: "incoming" | "outgoing";
  links: KnowledgeRecordResponse["links"];
  onSelectSubject: (subject: SubjectIdentity) => M;
}) => {
  const visible = links.filter((link) => link.direction === direction);
  return (
    h.section.children(PanelTitle(h, { children: viewChild(direction) }), viewChild(visible.length === 0 ? (
        EmptyState(h, { className: "py-3 text-xs", children: ["No ", viewChild(direction), " links."].flat() })
      ) : (
        h.div.class("grid gap-1.5").children(viewChild(visible.map((link) => (
            h.button.class("grid w-full grid-cols-[minmax(0,1fr)_auto] gap-3 border border-line bg-card p-2.5 text-left hover:border-line2 hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-up").key(String(link.id)).on("click", () => onSelectSubject(link.other)).attr("type", "button").children(h.span.class("min-w-0").children(h.span.class("block break-all text-xs font-semibold text-fg").children(viewChild(subjectLabel(link.other))), viewChild(link.why ? h.span.class("mt-1 block text-[11px] leading-4 text-dim").children(viewChild(link.why)) : null)), h.span.class("flex flex-col items-end gap-1").children(KindPill(h, { kind: link.role }), h.span.class("text-[9px] uppercase tracking-[0.08em] text-dim").children(viewChild(link.other.kind))))
          ))))
      )))
  );
}

export const Ledger = <M>(h: Html.H<M>, { ledger }: { ledger: KnowledgeRecordResponse["ledger"] }) => {
  return (
    h.section.children(h.div.class("mb-2 flex items-center justify-between gap-2").children(PanelTitle(h, { className: "mb-0", children: "Ledger" }), h.span.class("text-[10px] uppercase tracking-[0.08em] text-dim").children(viewChild(ledger.total_count), " total")), viewChild(ledger.entries.length === 0 ? (
        EmptyState(h, { className: "py-3 text-xs", children: "No ledger entries for this record." })
      ) : (
        h.div.class("grid gap-1.5").children(viewChild(ledger.entries.map((entry) => (
            h.article.class("border border-line bg-card p-2.5").key(String(`${entry.type}:${entry.id}`)).children(h.div.class("flex items-center justify-between gap-2").children(KindPill(h, { kind: entry.type }), h.time.class("text-[10px] text-dim").attr("datetime", viewAttr(entry.timestamp)).children(viewChild(entry.timestamp))), viewChild(entry.type === "pull_request" ? (
                h.div.class("mt-2 text-xs text-soft").children(h.span.class("font-mono text-fg").children(viewChild(entry.prRef)), " · ", viewChild(entry.summary))
              ) : entry.type === "submission" ? (
                h.div.class("mt-2 text-xs text-soft").children(h.span.class("font-mono text-fg").children("Score ", viewChild(entry.score)), " · ", viewChild(entry.description))
              ) : (
                h.div.class("mt-2 text-xs text-soft").children(viewChild(entry.summary))
              )))
          ))))
      )))
  );
}

export const KnowledgeRecordView = <M>(h: Html.H<M>, { error, loading = false, onSelectSubject, record }: RecordViewProps<M>) => {
  if (loading) return EmptyState(h, { className: "m-4", children: "Loading knowledge record…" });
  if (error) return EmptyState(h, { className: "m-4 text-down", children: ["Could not load record: ", viewChild(error)].flat() });
  if (!record?.subject) return EmptyState(h, { className: "m-4", children: "Select a unit, target, concept, or pattern." });
  const { subject, target_status: targetStatus } = record;
  const matchPct = statusNumber(targetStatus, "match_pct");
  const linked = statusBoolean(targetStatus, "linked");
  return (
    h.div.class("min-w-0 overflow-y-auto p-4").children(h.header.class("border border-line bg-panel p-3").children(h.div.class("flex flex-wrap items-start justify-between gap-3").children(h.div.class("min-w-0").children(h.div.class("break-all font-mono text-sm font-semibold text-fg").children(viewChild(subjectLabel(subject))), h.div.class("mt-2 flex flex-wrap items-center gap-2").children(KindPill(h, { kind: subject.kind }), viewChild(matchPct != null ? h.span.class("text-[11px] text-soft").children(viewChild(matchPct.toFixed(2)), "% match") : null), viewChild(linked != null ? h.span.class("text-[11px] text-soft").children(viewChild(linked ? "linked" : "not linked")) : null))), viewChild(record.indexed_at ? h.time.class("shrink-0 text-[10px] text-dim").attr("datetime", viewAttr(record.indexed_at)).children("Indexed ", viewChild(record.indexed_at)) : null))), h.section.class("mt-4").children(PanelTitle(h, { children: "Facts" }), h.div.class("grid gap-2").children(viewChild(FACT_ORDER.map((type) => FactCard(h, { fact: record.facts[type], type: type }))), viewChild(FACT_ORDER.every((type) => !record.facts[type]) ? EmptyState(h, { children: "No facts recorded for this subject." }) : null))), h.div.class("mt-4 grid gap-4 xl:grid-cols-2").children(LinkSection(h, { direction: "outgoing", links: record.links, onSelectSubject: onSelectSubject }), LinkSection(h, { direction: "incoming", links: record.links, onSelectSubject: onSelectSubject })), h.div.class("mt-4").children(Ledger(h, { ledger: record.ledger })))
  );
}
