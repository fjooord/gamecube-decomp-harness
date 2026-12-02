/** The rail's State disclosure: the harness, run, sync and knowledge facts in rows. */
import type { Html } from "@effect/ui/html";
import { MiniRows } from "@/components/primitives";
import { num, pct, shortId, text } from "@/lib/format";
import type { HarnessView } from "@/pages/workspace/_lib/types";

function syncSnapshot(view: HarnessView): { tone?: string; value: string } {
  const harnessState = view.harnessState;
  if (harnessState?.sync) return { value: text(harnessState.sync.status, "-") };
  const repoSync = harnessState?.repo_sync;
  if (!repoSync) return { value: "-" };
  if (!repoSync.needs_sync) return { tone: "text-up", value: "up to date" };
  return {
    tone: "text-warn",
    value: `${repoSync.behind_count ?? "-"} behind ${repoSync.upstream_ref || "upstream"}`,
  };
}

const row = (label: string, value: string, title?: string | null, tone?: string) => ({
  label,
  value,
  ...(title ? { title } : {}),
  ...(tone ? { tone } : {}),
});

export const StateSection = <M>(h: Html.H<M>, { view }: { readonly view: HarnessView }) => {
  const harnessState = view.harnessState;
  const harness = harnessState?.state;
  const run = harnessState?.run;
  const knowledge = harnessState?.knowledge;
  const sync = syncSnapshot(view);
  return h.div.class("p-3").children(
    MiniRows(h, {
      rows: [
        row("Worktree", harness?.source.worktree || view.game?.repoRoot || "-", harness?.source.worktree),
        row("Desired", harness?.execution.desired || "-"),
        row("Head", harness?.source.head ? shortId(harness.source.head) : "Not recorded", harness?.source.head),
        row("Run", run ? `${text(run.status, "-")} · ${text(run.scheduler_condition, "-")}` : "-"),
        row("Run id", run?.workflow_id || "-", run?.workflow_id),
        row(
          "Epoch",
          run?.active_epoch
            ? `Epoch ${num(run.active_epoch.ordinal)}${run.active_epoch.epoch_id ? ` · ${run.active_epoch.epoch_id}` : ""}`
            : "-",
          run?.active_epoch?.epoch_id,
        ),
        row("Queue", run ? `${num(run.admitted)} admitted · ${num(run.claimed)} claimed · ${num(run.running)} running` : "-"),
        row(
          "Changes",
          run
            ? `${num(run.progress.confirmed_changes)} confirmed · ${num(run.progress.tentative_changes)} tentative · ${num(run.progress.regressed_changes)} regressed`
            : "-",
        ),
        row("Score", run ? `baseline ${pct(run.progress.baseline_score)} -> confirmed ${pct(run.progress.confirmed_score)}` : "-"),
        row("Sync", sync.value, undefined, sync.tone),
        row("Knowledge", knowledge ? `${num(knowledge.queued)} queued · ${num(knowledge.processing)} processing · ${num(knowledge.failed)} failed` : "-"),
      ],
    }),
  );
};
