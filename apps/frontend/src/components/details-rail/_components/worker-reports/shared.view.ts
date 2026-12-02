// generated from src/components/details-rail/_components/worker-reports/shared.tsx@fd5fb86be09ac4bd26e6f577555a1800c38bca5b0d8aadf9fd0f5f16552d7d9f
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { asArray, asObject, clock, text, type JsonObject } from "@/lib/format"
import { compactValue, traceEventLabel, traceEventTone, traceScoreText } from "../../_lib/worker-reports"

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

function toolStatusTone(status: string): string {
  if (status === "ok") return "text-up";
  if (status === "tool_error" || status === "threw") return "text-warn";
  return "text-dim";
}

function durationLabel(value: unknown): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${Math.round(parsed)}ms` : "";
}

function toolEventDetail(event: JsonObject): string {
  const error = text(event.errorSummary) || text(event.errorKind);
  if (error) return error;
  const params = compactValue(event.params);
  if (params && params !== "{}") return params;
  return text(event.raw);
}

export const MetaItem = <M>(h: Html.H<M>, { label, value, valueClassName = "" }: { label: string; value: View.Input<M>; valueClassName?: string }) => {
  return (
    h.div.class("min-w-0").children(h.span.class("mr-1 text-faint").children(viewChild(label)), h.span.class(`break-words text-soft ${valueClassName}`).children(viewChild(value)))
  );
}

export const TraceSection = <M>(h: Html.H<M>, {
  activity,
  emptyText,
  showEmpty = true,
}: {
  activity: JsonObject;
  emptyText: string;
  showEmpty?: boolean;
}) => {
  const events = asArray(activity.recentEvents).map(asObject);
  if (events.length === 0) {
    if (!showEmpty) return null;
    return h.div.class("mt-2 border-t border-line pt-2 text-[11px] text-faint").children(viewChild(emptyText));
  }
  return (
    h.div.class("mt-2 border-t border-line pt-2").children(h.div.class("mb-1 flex items-baseline justify-between gap-2").children(h.span.class("text-[11px] font-bold uppercase text-dim").attr("title", "Runner-owned claim timeline from activity.jsonl: attempts, gate decisions, validation results, repairs.").children("Trace"), h.span.class("text-[10px] text-faint").children(viewChild(text(activity.source) === "return_gates" ? "from return gates" : `${events.length} events`))), h.div.class("grid gap-1 border-l-2 border-line pl-2.5").children(viewChild(events.map((event, index) => {
          const scoreText = traceScoreText(event);
          return (
            h.div.class("grid grid-cols-[52px_minmax(0,1fr)] gap-2 text-xs leading-5").key(String(`${text(event.createdAt)}-${index}`)).children(h.span.class("whitespace-nowrap pt-px text-[10px] text-faint").attr("title", viewAttr(text(event.createdAt))).children(viewChild(clock(event.createdAt))), h.span.class("min-w-0").children(h.span.class(`mr-1.5 font-semibold ${traceEventTone(text(event.eventType))}`).children(viewChild(traceEventLabel(event))), h.span.class("[overflow-wrap:anywhere] text-soft").children(viewChild(text(event.summary, text(event.raw)))), viewChild(scoreText ? h.span.class("ml-1.5 whitespace-nowrap text-dim").children(viewChild(scoreText)) : null), viewChild(!text(event.summary) && text(event.raw) ? h.pre.class("mt-1 max-h-24 overflow-auto border border-line bg-inset p-1 text-[10px] leading-4 text-dim").children(viewChild(text(event.raw))) : null)))
          );
        }))))
  );
}

export const ToolTraceSection = <M>(h: Html.H<M>, {
  activity,
  emptyText,
  showEmpty = true,
}: {
  activity: JsonObject;
  emptyText: string;
  showEmpty?: boolean;
}) => {
  const events = asArray(activity.recentToolEvents).map(asObject);
  if (events.length === 0) {
    if (!showEmpty) return null;
    return h.div.class("mt-2 border-t border-line pt-2 text-[11px] text-faint").children(viewChild(emptyText));
  }
  const count = Number(activity.toolEventCount);
  return (
    h.div.class("mt-2 border-t border-line pt-2").children(h.div.class("mb-1 flex items-baseline justify-between gap-2").children(h.span.class("text-[11px] font-bold uppercase text-dim").attr("title", "Recent Pi custom tool JSONL records from tool_events.jsonl for this worker state.").children("Pi / Tools"), h.span.class("text-[10px] text-faint").children(viewChild(Number.isFinite(count) && count > events.length ? `${events.length}/${count} lines` : `${events.length} lines`))), h.div.class("grid gap-1 border-l-2 border-line pl-2.5").children(viewChild(events.map((event, index) => {
          const status = text(event.status, "unknown");
          const detail = toolEventDetail(event);
          const raw = text(event.raw);
          const rawFallback = raw && (!text(event.tool) || !detail);
          return (
            h.div.class("grid grid-cols-[52px_minmax(0,1fr)] gap-2 text-xs leading-5").key(String(`${text(event.createdAt)}-${text(event.tool)}-${index}`)).children(h.span.class("whitespace-nowrap pt-px text-[10px] text-faint").attr("title", viewAttr(text(event.createdAt))).children(viewChild(clock(event.createdAt))), h.span.class("min-w-0").children(h.span.class(`mr-1.5 font-semibold ${toolStatusTone(status)}`).children(viewChild(text(event.tool, "tool"))), h.span.class("mr-1.5 text-dim").children(viewChild(status.replace(/_/g, " "))), viewChild(durationLabel(event.durationMs) ? h.span.class("mr-1.5 text-faint").children(viewChild(durationLabel(event.durationMs))) : null), viewChild(detail ? h.span.class("[overflow-wrap:anywhere] text-soft").children(viewChild(detail)) : null), viewChild(rawFallback ? h.pre.class("mt-1 max-h-24 overflow-auto border border-line bg-inset p-1 text-[10px] leading-4 text-dim").children(viewChild(raw)) : null)))
          );
        }))))
  );
}
