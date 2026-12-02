import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Button, InfoRows, PanelSection, PanelTitle, StatCard } from "@/components/primitives";
import { ChevronLeft } from "@/icons";
import { num, shortId } from "@/lib/format";
import {
  isSyncStageId,
  type OnAction,
  RepoSyncIdleCard,
  type SyncActionProjections,
  SyncActionsGrid,
  SyncConflictList,
  SyncIntakeStats,
  SyncPublicationCard,
  type SyncStageId,
  syncStageStates,
  SyncStagingProgress,
  SyncStalenessCard,
  syncActionProjections,
} from "@/pages/workspace/_components/sync";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import type { DispatchStateSyncReadModel, HarnessView } from "@/pages/workspace/_lib/types";

interface StageOptions<M> {
  readonly busy: boolean;
  readonly onAction: OnAction<M>;
  readonly projections: SyncActionProjections;
  readonly sync: DispatchStateSyncReadModel;
}

const IntakeDetail = <M>(h: Html.H<M>, sync: DispatchStateSyncReadModel) => {
  const batches = sync.intake.corpus_batches;
  return [
    ...SyncIntakeStats(h, { sync }),
    h.div.key("rows").class("mt-3").children(
      InfoRows(h, {
        rows: [
          ["Upstream from", h.span.attr("title", sync.intake.upstream_from).children(shortId(sync.intake.upstream_from))],
          ["Upstream to", h.span.attr("title", sync.intake.upstream_to).children(shortId(sync.intake.upstream_to))],
          ["Merged PRs", num(sync.intake.merged_pr_count)],
          ["Corpus batches", batches.length > 0 ? batches.join(", ") : "none"],
          ["Knowledge only", sync.intake.knowledge_only ? "yes" : "no"],
        ],
      }),
    ),
  ];
};

const ReconciliationDetail = <M>(h: Html.H<M>, { busy, onAction, projections, sync }: StageOptions<M>) => {
  const reconciliation = sync.pr_reconciliation;
  return [
    SyncStagingProgress(h, { staging: sync.staging })?.key("staging"),
    SyncConflictList(h, { busy, onAction, resolveConflictProjection: projections.resolveConflict, staging: sync.staging })?.key("conflicts"),
    h.div.key("stats").class("mt-3 grid grid-cols-2 gap-2 @[760px]:grid-cols-3 @[1040px]:grid-cols-6").children(
      StatCard(h, { label: "Total", value: num(reconciliation.total) }).key("total"),
      StatCard(h, { label: "Clean", value: num(reconciliation.clean) }).key("clean"),
      StatCard(h, { label: "Auto-resolved", value: num(reconciliation.auto_resolved) }).key("auto"),
      StatCard(h, { label: "Needs operator", tone: reconciliation.needs_operator > 0 ? "text-warn" : "text-soft", value: num(reconciliation.needs_operator) }).key("operator"),
      StatCard(h, { label: "Pushed", value: num(reconciliation.pushed) }).key("pushed"),
      StatCard(h, { label: "Pending pushes", value: num(reconciliation.pending_pushes) }).key("pending"),
    ),
  ];
};

const ValidationDetail = <M>(h: Html.H<M>, { busy, onAction, projections, sync }: StageOptions<M>) => {
  const staging = sync.staging;
  return [
    SyncStalenessCard(h, { busy, cancelProjection: projections.cancel, onAction, staleness: sync.staleness })?.key("staleness"),
    h.div.key("stats").class("mt-3 grid grid-cols-2 gap-2 @[760px]:grid-cols-3").children(
      StatCard(h, { label: "Upstream commits merged", value: staging ? num(staging.commits_behind) : "-" }).key("merged"),
      StatCard(h, { label: "Minor auto-resolved", value: staging ? num(staging.minor_auto_resolved_count) : "-" }).key("minor"),
      StatCard(h, {
        label: "Awaiting operator",
        tone: staging?.conflicts_awaiting_operator ? "text-warn" : "text-soft",
        value: staging ? num(staging.conflicts_awaiting_operator) : "-",
      }).key("awaiting"),
    ),
  ];
};

const PublicationDetail = <M>(h: Html.H<M>, sync: DispatchStateSyncReadModel) => [
  h.div.key("stats").class("grid grid-cols-1 gap-2 @[640px]:grid-cols-3").children(
    StatCard(h, { label: "Prior head", value: h.span.attr("title", sync.publish_preview.prior_head).children(shortId(sync.publish_preview.prior_head)) }).key("prior"),
    StatCard(h, { label: "New head", value: h.span.attr("title", sync.publish_preview.new_head).children(shortId(sync.publish_preview.new_head)) }).key("new"),
    StatCard(h, { label: "Series pushes", value: num(sync.publish_preview.series_pushes) }).key("pushes"),
  ),
  SyncPublicationCard(h, { sync })?.key("publication"),
];

const StageContent = <M>(h: Html.H<M>, stage: string, options: StageOptions<M>) => {
  if (stage === "requested" || stage === "ingesting") return IntakeDetail(h, options.sync);
  if (stage === "reconciling") return ReconciliationDetail(h, options);
  if (stage === "validating") return ValidationDetail(h, options);
  if (stage === "publishing" || stage === "published") return PublicationDetail(h, options.sync);
  return [h.div.key("unknown").class("border border-dashed border-line2 bg-card p-4 text-sm text-dim").children(`Unknown sync stage: ${stage}`)];
};

/**
 * One sync stage's detail page. `lastKnownStage` is the stage the page last
 * saw for this workflow (React kept it in a ref); `activity` is the
 * operation activity panel.
 */
export const SyncStageDetailPage = <M>(h: Html.H<M>, props: {
  readonly activity: View.Content<M> | null;
  readonly busy: boolean;
  readonly lastKnownStage: SyncStageId;
  readonly onAction: OnAction<M>;
  readonly onBack: M;
  readonly stage: string;
  readonly view: HarnessView;
}) => {
  const harnessState = props.view.harnessState;
  const sync = harnessState?.sync ?? null;
  const repoSync = harnessState?.repo_sync ?? null;
  const projections = syncActionProjections(harnessState);
  const knownStage = isSyncStageId(props.stage) ? props.stage : null;
  const stageState = knownStage && sync ? syncStageStates(sync.status, props.lastKnownStage)[knownStage] : "todo";
  const stageStateLabel = stageState === "todo" ? "upcoming" : stageState;
  const stageStateTone = stageState === "done" ? "status-tag-live" : stageState === "current" ? "status-tag-warn" : "";
  return h.div.class("grid gap-4").children(
    h.div.key("head").class("flex flex-wrap items-center justify-between gap-3").children(
      h.div.key("title").class("flex min-w-0 flex-wrap items-center gap-3").children(
        Button(h, { icon: ChevronLeft(h, { size: 13 }), onClick: props.onBack, type: "button", children: "Back to Sync" }).key("back"),
        h.h3.key("heading").class("m-0 text-lg font-bold text-fg").children(`Sync · ${prettyStatus(props.stage)}`),
      ),
      h.span.key("state").class(`status-tag ${stageStateTone}`).children(h.span.class("lamp"), stageStateLabel),
    ),
    PanelSection(h, {
      children: [
        PanelTitle(h, { children: `${prettyStatus(props.stage)} Stage` }).key("title"),
        ...(sync
          ? StageContent(h, props.stage, { busy: props.busy, onAction: props.onAction, projections, sync })
          : [h.div.key("idle").class("grid gap-3").children(
            h.div.key("note").class("border border-line bg-inset px-3 py-2 text-xs text-dim").children("No sync workflow is active. This stage has no live workflow data."),
            RepoSyncIdleCard(h, { busy: props.busy, onAction: props.onAction, repoSync, startProjection: projections.start }).key("idle-card"),
          )]),
      ],
    }).key("stage"),
    PanelSection(h, { children: [PanelTitle(h, { children: "Operation Activity" }).key("title"), props.activity] }).key("activity"),
    PanelSection(h, {
      children: [
        PanelTitle(h, { children: "Sync Actions" }).key("title"),
        SyncActionsGrid(h, { busy: props.busy, onAction: props.onAction, projections }).key("actions"),
      ],
    }).key("actions"),
  );
};
