import type { Html } from "@effect/ui/html";
import { InfoRows, PanelSection, PanelTitle } from "@/components/primitives";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessView } from "@/pages/workspace/_lib/types";

/** The harness state: worktree, heads, desired state, readiness, blockers and notices. */
export const HarnessSummary = <M>(h: Html.H<M>, { view }: { readonly view: HarnessView }) => {
  const state = view.harnessState;
  const harness = state?.state;
  return PanelSection(h, {
    children: [
      PanelTitle(h, { children: "Harness" }).key("title"),
      InfoRows(h, {
        rows: [
          ["Worktree", harness?.source.worktree || view.game?.repoRoot || "Not configured"],
          ["Accepted head", harness?.source.head || "Not recorded"],
          ["Upstream baseline", harness?.source.upstream_revision || "Not recorded"],
          ["Desired state", harness ? prettyStatus(harness.execution.desired) : "Not initialized"],
          ["Workflow", state?.active_workflow?.headline || (harness ? prettyStatus(harness.execution.status) : "Initial Sync required")],
          ["Epoch", harness?.history.epoch_id || state?.run?.active_epoch?.epoch_id || "None"],
          ["Sync", harness?.history.sync_id || state?.sync?.workflow_id || "None"],
          ["Save point", harness?.history.save_point_id || "Not recorded"],
        ],
      }).key("rows"),
      harness
        ? h.div.key("readiness").class("mt-3 grid gap-2").children(
          h.div.key("gates").class("flex flex-wrap gap-2").attr("aria-label", "Run readiness").children(
            Object.entries(harness.readiness).map(([gate, status]) =>
              h.span
                .key(gate)
                .class(`border border-line px-2 py-1 text-xs ${status === "ready" ? "text-up" : "text-warn"}`)
                .children(`${prettyStatus(gate)}: ${prettyStatus(status)}`)
            ),
          ),
          harness.execution.blockers.map((blocker) =>
            h.p.key(`blocker:${blocker.code}:${blocker.source_id}`).class("m-0 text-xs text-warn").children(blocker.message)
          ),
          (harness.notices ?? []).map((notice) =>
            h.p
              .key(`notice:${notice.code}:${notice.source_id}`)
              .class("m-0 text-xs text-dim")
              .attr("aria-label", `Notice ${notice.code}`)
              .children(notice.message)
          ),
          harness.execution.desired === "paused"
            ? h.p.key("paused").class("m-0 text-xs text-dim").children("Paused. Sync preserves this setting; the next epoch waits for Resume.")
            : null,
        )
        : h.p.key("uninitialized").class("mb-0 text-xs text-warn").children("Harness state is not initialized. Existing evidence remains available."),
    ],
  });
};
