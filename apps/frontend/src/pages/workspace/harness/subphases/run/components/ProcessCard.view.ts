// generated from src/pages/workspace/harness/subphases/run/components/ProcessCard.tsx@51b5405ba05f4d9f868926db5a987c4ed9781cdc5488c34b709c84b69d593d9e
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { clock, type FormState, text } from "@/lib/format"
import { processName } from "@/pages/workspace/_lib/model"
import type { HarnessView } from "@/pages/workspace/_lib/types"
import { InfoRows, PanelSection, PanelTitle, Pill } from "../../../../../../components/primitives.view.ts"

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

export const ProcessCard = <M>(h: Html.H<M>, { form, view }: { form: FormState; view: HarnessView }) => {
  const selectedName = processName(form.processName);
  const display = view.process.display;
  return (
    PanelSection(h, { children: [PanelTitle(h, { children: "Process" }), h.div.class("mb-3 flex items-center justify-between gap-2").children(Pill(h, { state: view.process.pillState }), h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs text-dim").children(viewChild(text(display.name, selectedName)))), InfoRows(h, { rows: [
          ["PID", text(display.pid, "-")],
          ["Started", display.startedAt ? clock(display.startedAt) : "-"],
          ["Exit", String(display.exitCode ?? display.signal ?? "-")],
          ["Run", view.harnessLabel],
        ] })] })
  );
}
