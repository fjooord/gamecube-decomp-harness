import type { Html } from "@effect/ui/html";
import { PanelSection, PanelTitle } from "@/components/primitives";
import {
  type OnAction,
  RepoSyncIdleCard,
  SyncActionsGrid,
  SyncConflictList,
  SyncIntakeStats,
  SyncPublicationCard,
  SyncStagingProgress,
  SyncStalenessCard,
  SyncStatusTag,
} from "@/pages/workspace/_components/sync";
import { harnessStateAction } from "@/pages/workspace/_lib/model";
import type { HarnessStateViewModel } from "@/pages/workspace/_lib/types";

/** The game's sync state and its controls, from the server projection. */
export const SyncStateCard = <M>(h: Html.H<M>, { busy, harnessState, onAction }: {
  readonly busy: boolean;
  readonly harnessState: HarnessStateViewModel | null;
  readonly onAction: OnAction<M>;
}) => {
  const sync = harnessState?.sync ?? null;
  const repoSync = harnessState?.repo_sync ?? null;
  const projections = {
    start: harnessStateAction(harnessState, "sync.start"),
    resolveConflict: harnessStateAction(harnessState, "sync.resolve_conflict"),
    publish: harnessStateAction(harnessState, "sync.publish"),
    cancel: harnessStateAction(harnessState, "sync.cancel"),
    recover: harnessStateAction(harnessState, "sync.recover"),
  };
  return PanelSection(h, {
    children: [
      h.div.key("head").class("mb-3 flex flex-wrap items-center justify-between gap-2").children(
        PanelTitle(h, { className: "mb-0", children: "Game Sync" }).key("title"),
        SyncStatusTag(h, { repoSync, sync }).key("status"),
      ),
      ...(sync
        ? SyncIntakeStats(h, { sync })
        : [RepoSyncIdleCard(h, { busy, onAction, repoSync, startProjection: projections.start }).key("idle")]),
      SyncStagingProgress(h, { staging: sync?.staging ?? null })?.key("staging"),
      SyncConflictList(h, { busy, onAction, resolveConflictProjection: projections.resolveConflict, staging: sync?.staging ?? null })?.key("conflicts"),
      ...(sync
        ? [
          SyncStalenessCard(h, { busy, cancelProjection: projections.cancel, onAction, staleness: sync.staleness })?.key("staleness"),
          SyncPublicationCard(h, { sync })?.key("publication"),
        ]
        : []),
      SyncActionsGrid(h, { busy, onAction, projections }).key("actions"),
    ],
  });
};
