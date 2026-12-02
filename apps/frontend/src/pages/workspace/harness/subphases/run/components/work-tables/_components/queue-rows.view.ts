// generated from src/pages/workspace/harness/subphases/run/components/work-tables/_components/queue-rows.tsx@726ea6da754719b55bf67959cd7d31f1486dac01e19e1faf690d11e1c446ff80
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { pct, text, type JsonObject } from "@/lib/format"
import { queueRowStatus } from "../_lib/queue"
import { LabelWithUnverified, StackCell } from "../../../../../../../../components/primitives.view.ts"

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

export const EpochRows = <M>(h: Html.H<M>, { rows }: { rows: JsonObject[] }) => {
  return (
    [viewChild(rows.map((file) => {
        // Readiness rows (deferred, blocked) show what they wait on instead of the path.
        const waitingOn = text(file.readinessStatus) ? text(file.reason) : "";
        return (
          h.tr.class("row-rhythm-2").key(String(`${text(file.epochTargetId)}-${text(file.symbol)}`)).children(h.td.attr("title", viewAttr([text(file.sourcePath) || text(file.unit) || text(file.symbol), waitingOn].filter(Boolean).join("\n"))).children(StackCell(h, { primary: LabelWithUnverified(h, { label: text(file.symbol, "-"), row: file }), secondary: waitingOn || text(file.sourcePath) || text(file.unit) })), h.td.class("w-[92px] text-right").children(viewChild(pct(file.fuzzy))), h.td.class("w-32 text-right").attr("title", viewAttr(text(file.reason) || text(file.targetStatus) || text(file.epochTargetStatus))).children(StackCell(h, { primary: queueRowStatus(file) })))
        );
      }))].flat()
  );
}
