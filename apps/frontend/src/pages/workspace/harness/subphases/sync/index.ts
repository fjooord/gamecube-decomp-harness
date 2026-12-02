import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { PanelSection, PanelTitle } from "@/components/primitives";
import { shortId } from "@/lib/format";
import { SyncIngestFlow, SyncStagePipeline, type SyncStageId, SyncStatusTag } from "@/pages/workspace/_components/sync";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { HarnessView } from "@/pages/workspace/_lib/types";

/**
 * The Sync view: the stage pipeline and the ingest flow of the active sync.
 * `lastKnownStage` is the stage the page last saw for this workflow (React
 * kept it in a ref); `activity` is the operation activity panel.
 */
export const SyncModePage = <M>(h: Html.H<M>, { activity, busy, lastKnownStage, onSelectStage, view }: {
  readonly activity: View.Content<M> | null;
  readonly busy: boolean;
  readonly lastKnownStage: SyncStageId;
  readonly onSelectStage: (stage: SyncStageId) => M;
  readonly view: HarnessView;
}) => {
  const sync = view.harnessState?.sync ?? null;
  const repoSync = view.harnessState?.repo_sync ?? null;
  if (!sync) {
    return h.div.class("flex flex-wrap items-center gap-2 border-b border-line pb-2 text-[11px]").children(
      SyncStatusTag(h, { repoSync, sync: null }).key("status"),
      h.span.key("note").class("font-mono text-dim").children(
        busy
          ? "Pulling things down…"
          : repoSync?.needs_sync
          ? `Harness head is behind ${repoSync.upstream_ref}; start a sync from the details rail.`
          : "No sync workflow is active.",
      ),
    );
  }
  const interrupted = sync.status === "blocked" || sync.status === "cancelled";
  const upstreamOpen = Number.isFinite(view.prSummary.upstreamOpen) ? view.prSummary.upstreamOpen : null;
  return h.div.class("grid gap-4 @[820px]:grid-cols-[210px_1fr]").children(
    PanelSection(h, {
      children: [
        h.div.key("head").class("mb-3 flex flex-wrap items-center justify-between gap-2").children(
          PanelTitle(h, { className: "mb-0", children: "Sync Pipeline" }).key("title"),
          interrupted
            ? h.span.key("status").class(`status-tag ${sync.status === "blocked" ? "status-tag-warn" : "border-down/50 bg-down/10 text-down"}`).children(
              h.span.class("lamp"),
              prettyStatus(sync.status),
            )
            : null,
        ),
        SyncStagePipeline(h, { lastKnownStage, onSelectStage, orientation: "vertical", status: sync.status }).key("pipeline"),
      ],
    }).key("pipeline"),
    h.div.key("flow").class("grid content-start gap-4").children(
      SyncIngestFlow(h, { busy, sync, upstreamOpen }).key("ingest"),
      sync.publication
        ? h.div.key("published").class("font-mono text-[11px] text-dim").children(
          "published · ",
          h.span.attr("title", sync.publication.prior_head).children(shortId(sync.publication.prior_head)),
          " -> ",
          h.span.attr("title", sync.publication.new_head).children(shortId(sync.publication.new_head)),
        )
        : null,
      activity,
    ),
  );
};
