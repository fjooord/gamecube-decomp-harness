// generated from src/pages/workspace/harness/summary.tsx@053fa62e0193e6d8a73af24e15cb9e8eae4c338e4e91ed45b92abc8858482f10
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"
import { prettyStatus } from "@/pages/workspace/_lib/model"
import type { HarnessView } from "@/pages/workspace/_lib/types"
import { InfoRows, PanelSection, PanelTitle } from "../../../components/primitives.view.ts"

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

export const HarnessSummary = <M>(h: Html.H<M>, { view }: { view: HarnessView }) => {
  const state = view.harnessState;
  const harness = state?.state;
  return (
    PanelSection(h, { children: [PanelTitle(h, { children: "Harness" }), InfoRows(h, { rows: [
        ["Worktree", harness?.source.worktree || view.game?.repoRoot || "Not configured"],
        ["Accepted head", harness?.source.head || "Not recorded"],
        ["Upstream baseline", harness?.source.upstream_revision || "Not recorded"],
        ["Desired state", harness ? prettyStatus(harness.execution.desired) : "Not initialized"],
        ["Workflow", state?.active_workflow?.headline || (harness ? prettyStatus(harness.execution.status) : "Initial Sync required")],
        ["Epoch", harness?.history.epoch_id || state?.run?.active_epoch?.epoch_id || "None"],
        ["Sync", harness?.history.sync_id || state?.sync?.workflow_id || "None"],
        ["Save point", harness?.history.save_point_id || "Not recorded"],
      ] }), viewChild(harness ? (
        h.div.class("mt-3 grid gap-2").children(h.div.class("flex flex-wrap gap-2").attr("aria-label", "Run readiness").children(viewChild(Object.entries(harness.readiness).map(([gate, status]) => (
              h.span.class(`border border-line px-2 py-1 text-xs ${status === "ready" ? "text-up" : "text-warn"}`).key(String(gate)).children(viewChild(prettyStatus(gate)), ": ", viewChild(prettyStatus(status)))
            )))), viewChild(harness.execution.blockers.map((blocker) => h.p.class("m-0 text-xs text-warn").key(String(`${blocker.code}:${blocker.source_id}`)).children(viewChild(blocker.message)))), viewChild((harness.notices ?? []).map((notice) => h.p.class("m-0 text-xs text-dim").key(String(`${notice.code}:${notice.source_id}`)).attr("aria-label", viewAria(`Notice ${notice.code}`) as Html.Attributes["aria-label"]).children(viewChild(notice.message)))), viewChild(harness.execution.desired === "paused" ? h.p.class("m-0 text-xs text-dim").children("Paused. Sync preserves this setting; the next epoch waits for Resume.") : null))
      ) : h.p.class("mb-0 text-xs text-warn").children("Harness state is not initialized. Existing evidence remains available."))].flat() })
  );
}
