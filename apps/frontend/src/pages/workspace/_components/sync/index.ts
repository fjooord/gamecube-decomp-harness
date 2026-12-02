/**
 * The sync panel's view functions, shared by the overview, the harness Sync
 * views and the details rail. Each takes the caller's h; `onAction` returns
 * the caller's message for a dashboard action (React: onAction(action)).
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Button, StatCard } from "@/components/primitives";
import { AlertTriangle, Ban, Check, Database, RotateCcw, X } from "@/icons";
import { ago, num, shortId } from "@/lib/format";
import { harnessStateAction, prettyStatus } from "@/pages/workspace/_lib/model";
import type {
  DashboardAction,
  DispatchStateActionProjection,
  DispatchStateRepoSyncReadModel,
  DispatchStateSyncReadModel,
  DispatchStateSyncStatus,
  HarnessStateViewModel,
} from "@/pages/workspace/_lib/types";

export const SYNC_STAGES = [
  { id: "requested", label: "Requested" },
  { id: "ingesting", label: "Ingesting" },
  { id: "reconciling", label: "Reconciling" },
  { id: "validating", label: "Validating" },
  { id: "publishing", label: "Publishing" },
  { id: "published", label: "Published" },
] as const;

export type SyncStageId = (typeof SYNC_STAGES)[number]["id"];
export type SyncStageState = "done" | "current" | "todo";

const syncStageByStatus: Partial<Record<DispatchStateSyncStatus, SyncStageId>> = {
  requested: "requested",
  ingesting: "ingesting",
  reconciling: "reconciling",
  validating: "validating",
  validated: "publishing",
  publishing: "publishing",
  published: "published",
};

export function syncStageForStatus(status: DispatchStateSyncStatus | null | undefined): SyncStageId | null {
  return status ? syncStageByStatus[status] ?? null : null;
}

export function isSyncStageId(value: string): value is SyncStageId {
  return SYNC_STAGES.some((stage) => stage.id === value);
}

export function syncStageStates(
  status: DispatchStateSyncStatus | null | undefined,
  lastKnownStage: SyncStageId = "requested",
): Record<SyncStageId, SyncStageState> {
  const current = syncStageForStatus(status) ?? lastKnownStage;
  const currentIndex = SYNC_STAGES.findIndex((stage) => stage.id === current);
  const states = Object.fromEntries(
    SYNC_STAGES.map((stage, index) => [stage.id, index < currentIndex ? "done" : index === currentIndex ? "current" : "todo"]),
  ) as Record<SyncStageId, SyncStageState>;
  if (status === "validated") states.validating = "done";
  return states;
}

function syncStageTone(state: SyncStageState): string {
  if (state === "done") return "text-up";
  if (state === "current") return "text-warn";
  return "text-dim";
}

function projectionTitle(projection: DispatchStateActionProjection | null): string {
  if (!projection) return "Action is missing from the server projection.";
  if (projection.enabled) return projection.expected_transition;
  return projection.blocked_by.map((blocker) => blocker.message || prettyStatus(blocker.code)).join("; ") || "Blocked by the server projection.";
}

function progressPercent(applied: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((applied / total) * 100)));
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${num(count)} ${count === 1 ? singular : plural}`;
}

function knowledgeIntakeLabel(sync: DispatchStateSyncReadModel): string {
  const intake = sync.publication?.knowledge_intake;
  if (!intake) return "-";
  const parts = [pluralize(intake.fetched_prs, "PR"), pluralize(intake.tasks_enqueued, "task")];
  if (intake.renames_applied > 0) parts.push(pluralize(intake.renames_applied, "rename"));
  return parts.join(" · ");
}

export type OnAction<M> = (action: DashboardAction) => M;

const SyncProjectedButton = <M>(h: Html.H<M>, options: {
  readonly action: DashboardAction;
  readonly busy: boolean;
  readonly children: string;
  readonly icon: View.Input<M>;
  readonly onAction: OnAction<M>;
  readonly projection: DispatchStateActionProjection | null;
  readonly tone?: "default" | "primary" | "warning" | "danger" | undefined;
}) =>
  Button(h, {
    disabled: options.busy || !options.projection?.enabled,
    icon: options.icon,
    onClick: options.onAction(options.action),
    title: projectionTitle(options.projection),
    tone: options.tone,
    type: "button",
    children: options.children,
  });

const StaleTag = <M>(h: Html.H<M>, title: string | undefined, label: string) =>
  h.span.class("status-tag status-tag-warn").attr("title", title).children(AlertTriangle(h, { size: 11 }), label);

export const SyncStatusTag = <M>(h: Html.H<M>, { repoSync, sync }: {
  readonly repoSync: DispatchStateRepoSyncReadModel | null;
  readonly sync: DispatchStateSyncReadModel | null;
}) => {
  const tone = sync?.status === "published" || sync?.status === "validated"
    ? "status-tag-live"
    : sync && ["blocked", "publishing"].includes(sync.status)
    ? "status-tag-warn"
    : !sync && repoSync?.needs_sync
    ? "status-tag-warn"
    : "";
  return h.div.class("flex flex-wrap items-center gap-2").children(
    sync?.staleness.stale ? StaleTag(h, sync.staleness.blocker?.message, " stale").key("stale") : null,
    h.span
      .key("status")
      .class(`status-tag ${tone}`)
      .attr("title", !sync && repoSync?.needs_sync ? `Harness head is behind ${repoSync.upstream_ref}.` : undefined)
      .children(
        h.span.class("lamp"),
        sync ? prettyStatus(sync.status) : repoSync ? (repoSync.needs_sync ? "Sync needed" : "Up to date") : "No sync",
      ),
  );
};

export const SyncIntakeStats = <M>(h: Html.H<M>, { sync }: { readonly sync: DispatchStateSyncReadModel }) => {
  const discord = sync.discord;
  return [
    h.div.key("intake").class("mb-2 flex flex-wrap items-center gap-2 text-[11px] text-soft").children(
      h.span.key("found").children(`Found ${num(sync.intake.merged_pr_count)} merged PRs`),
      discord?.refresh?.status === "failed"
        ? StaleTag(h, discord.refresh.detail ?? undefined, ` Discord refresh: ${(discord.refresh.detail || "failed").slice(0, 80)}`).key("discord")
        : null,
    ),
    h.div.key("stats-a").class("grid grid-cols-2 gap-2 @[760px]:grid-cols-4").children(
      StatCard(h, { label: "Upstream from", value: shortId(sync.intake.upstream_from) }).key("from"),
      StatCard(h, { label: "Upstream to", value: shortId(sync.intake.upstream_to) }).key("to"),
      StatCard(h, { label: "Merged PRs", value: num(sync.intake.merged_pr_count) }).key("merged"),
      StatCard(h, { label: "Corpus batches", value: num(sync.intake.corpus_batches.length) }).key("batches"),
    ),
    h.div.key("stats-b").class("mt-2 grid grid-cols-2 gap-2 @[760px]:grid-cols-4").children(
      StatCard(h, { label: "Intake", value: sync.intake.knowledge_only ? "knowledge only" : "source + knowledge" }).key("intake"),
      StatCard(h, { label: "PR series", value: num(sync.pr_reconciliation.total) }).key("series"),
      StatCard(h, { label: "Auto-resolved", value: num(sync.pr_reconciliation.auto_resolved) }).key("auto"),
      StatCard(h, { label: "Pending pushes", value: num(sync.pr_reconciliation.pending_pushes) }).key("pending"),
    ),
  ];
};

const RepoSyncStats = <M>(h: Html.H<M>, { repoSync }: { readonly repoSync: DispatchStateRepoSyncReadModel | null }) =>
  h.div.class("grid grid-cols-2 gap-2 @[760px]:grid-cols-4").children(
    StatCard(h, {
      label: "Harness head",
      value: h.span.attr("title", repoSync?.head ?? undefined).children(repoSync?.head ? shortId(repoSync.head) : "-"),
    }).key("head"),
    StatCard(h, {
      label: "Upstream",
      value: h.span.attr("title", repoSync?.upstream_anchor ?? undefined).children(
        repoSync?.upstream_ref
          ? `${repoSync.upstream_ref} @ ${repoSync.local_upstream_sha ? shortId(repoSync.local_upstream_sha) : "-"}`
          : "-",
      ),
    }).key("upstream"),
    StatCard(h, {
      label: "Behind",
      tone: repoSync?.behind_count === null || !repoSync ? "text-dim" : repoSync.behind_count > 0 ? "text-warn" : "text-up",
      value: !repoSync || repoSync.behind_count === null
        ? "unknown"
        : repoSync.behind_count === 0
        ? "up to date"
        : `${num(repoSync.behind_count)} commits behind`,
    }).key("behind"),
    StatCard(h, { label: "Last synced", value: repoSync?.last_synced_at ? `${ago(repoSync.last_synced_at)} ago` : "-" }).key("synced"),
  );

export const RepoSyncIdleCard = <M>(h: Html.H<M>, { busy, onAction, repoSync, startProjection }: {
  readonly busy: boolean;
  readonly onAction: OnAction<M>;
  readonly repoSync: DispatchStateRepoSyncReadModel | null;
  readonly startProjection: DispatchStateActionProjection | null;
}) =>
  h.div.class(repoSync?.needs_sync ? "border border-warn/40 bg-warn/10 p-3" : "").children(
    RepoSyncStats(h, { repoSync }).key("stats"),
    h.div.key("actions").class("mt-2 flex flex-wrap items-center justify-between gap-2").children(
      h.span.key("note").class("text-[11px] text-dim").children(
        repoSync?.needs_sync
          ? `Harness head is behind ${repoSync.upstream_ref}; start a sync to catch up.`
          : "No sync workflow is active.",
      ),
      SyncProjectedButton(h, {
        action: "syncStart",
        busy,
        icon: Database(h, { size: 12 }),
        onAction,
        projection: startProjection,
        tone: repoSync?.needs_sync ? "primary" : undefined,
        children: busy ? "Pulling things down…" : "Sync",
      }).key("sync"),
    ),
  );

interface JobCounts {
  readonly jobs_total: number;
  readonly jobs_succeeded: number;
  readonly jobs_processing: number;
  readonly jobs_failed: number;
}

const ProgressBar = <M>(h: Html.H<M>, label: string, percent: number) =>
  h.div
    .attr("aria-label", `${label} ${percent}%`)
    .attr("aria-valuemax", "100")
    .attr("aria-valuemin", "0")
    .attr("aria-valuenow", String(percent))
    .class("h-1.5 overflow-hidden bg-raised")
    .attr("role", "progressbar")
    .children(h.div.class("h-full bg-up").style({ width: `${percent}%` }));

const JobFooter = <M>(h: Html.H<M>, jobs: JobCounts) =>
  h.div.class("mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim").children(
    h.span.key("processing").children(`${jobs.jobs_processing} processing`),
    jobs.jobs_failed > 0 ? h.span.key("failed").class("text-down").children(`${jobs.jobs_failed} failed`) : null,
  );

const SyncKnowledgeProgressRow = <M>(h: Html.H<M>, { jobs, label, progressLabel, trailing }: {
  readonly jobs: JobCounts;
  readonly label: string;
  readonly progressLabel: string;
  readonly trailing: string | null;
}) =>
  h.div.children(
    h.div.key("head").class("mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(
      h.span.key("label").children(label),
      trailing ? h.span.key("trailing").class("text-soft").children(trailing) : null,
    ),
    ProgressBar(h, progressLabel, progressPercent(jobs.jobs_succeeded, jobs.jobs_total)).key("bar"),
    JobFooter(h, jobs).key("footer"),
  );

type SyncIngestStepState = "active" | "done" | "pending";

const SyncIngestStepMarker = <M>(h: Html.H<M>, state: SyncIngestStepState, step: number) => {
  if (state === "done") {
    return h.span.class("flex size-5 items-center justify-center text-up").attr("aria-label", "Done").children(Check(h, { size: 14 }));
  }
  if (state === "active") {
    return h.span.class("status-tag status-tag-warn flex size-5 items-center justify-center p-0").attr("aria-label", "Active").children(h.span.class("lamp"));
  }
  return h.span.class("flex size-5 items-center justify-center rounded-full border border-line text-[10px] text-dim").attr("aria-label", "Pending").children(String(step));
};

const SyncIngestStepCard = <M>(h: Html.H<M>, { children, label, state, step }: {
  readonly children: ReadonlyArray<View.Input<M>>;
  readonly label: string;
  readonly state: SyncIngestStepState;
  readonly step: number;
}) => {
  const tone = state === "done" ? "border-up/40 bg-up/10" : state === "active" ? "border-warn/40 bg-warn/10" : "border-line bg-card";
  return h.div.class(`border p-3 ${tone}`).children(
    h.div.key("head").class("mb-2 flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(
      SyncIngestStepMarker(h, state, step).key("marker"),
      h.span.key("label").children(label),
    ),
    ...children,
  );
};

export const SyncIngestFlow = <M>(h: Html.H<M>, { busy, sync, upstreamOpen }: {
  readonly busy: boolean;
  readonly sync: DispatchStateSyncReadModel;
  readonly upstreamOpen: number | null;
}) => {
  const refresh = sync.discord?.refresh;
  const knowledgeJobs = sync.knowledge_jobs;
  const pullState: SyncIngestStepState = busy || refresh?.status === "running" ? "active" : "done";
  const ingestState: SyncIngestStepState = !knowledgeJobs || knowledgeJobs.jobs_total === 0
    ? "pending"
    : knowledgeJobs.jobs_succeeded === knowledgeJobs.jobs_total
    ? "done"
    : "active";
  return h.div.class("grid gap-3").children(
    SyncIngestStepCard(h, {
      label: "Pull / Discovery",
      state: pullState,
      step: 1,
      children: [
        h.div.key("found").class("text-[11px] text-soft").children(`Discovered ${num(sync.intake.merged_pr_count)} merged PRs`),
        refresh?.status === "ok"
          ? h.div.key("ok").class("mt-1.5 text-[11px] text-dim").children(
            refresh.messages_pulled ? `Discord: ${num(refresh.messages_pulled)} new messages` : "No new Discord messages",
          )
          : null,
        refresh?.status === "failed"
          ? h.div.key("failed").class("mt-1.5").children(
            StaleTag(h, refresh.detail ?? undefined, ` Discord refresh: ${(refresh.detail || "failed").slice(0, 80)}`),
          )
          : null,
        pullState === "active" ? h.div.key("pulling").class("mt-1.5 text-[11px] text-warn").children("Pulling things down…") : null,
      ],
    }).key("pull"),
    SyncIngestStepCard(h, {
      label: "Ingestion",
      state: ingestState,
      step: 2,
      children: [
        knowledgeJobs
          ? h.div.key("jobs").class("grid gap-3").children(
            SyncKnowledgeProgressRow(h, {
              jobs: knowledgeJobs.prs,
              label: `PRS: ${knowledgeJobs.prs.jobs_succeeded}/${knowledgeJobs.prs.jobs_total}`,
              progressLabel: "PR ingestion",
              trailing: upstreamOpen !== null ? `${upstreamOpen} open upstream` : null,
            }).key("prs"),
            knowledgeJobs.discord.jobs_total > 0
              ? SyncKnowledgeProgressRow(h, {
                jobs: knowledgeJobs.discord,
                label: `DISCORD: ${knowledgeJobs.discord.jobs_succeeded}/${knowledgeJobs.discord.jobs_total} batches`,
                progressLabel: "Discord ingestion",
                trailing: null,
              }).key("discord")
              : h.div.key("discord-none").class("text-[11px] text-dim").children("Discord: nothing new to ingest"),
          )
          : h.div.key("waiting").class("text-[11px] text-dim").children("Waiting for ingestion jobs"),
      ],
    }).key("ingest"),
  );
};

export const SyncStagingProgress = <M>(h: Html.H<M>, { staging }: { readonly staging: DispatchStateSyncReadModel["staging"] }) => {
  if (!staging) return null;
  return h.div.class("mt-3 border border-line bg-card p-3").children(
    h.div.key("head").class("mb-1.5 flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(
      h.span.key("title").children("Staging progress"),
      h.span.key("merged").class("text-soft").children(`${pluralize(staging.commits_behind, "upstream commit")} merged`),
    ),
    h.div.key("counts").class("mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim").children(
      h.span.key("minor").children(`${num(staging.minor_auto_resolved_count)} minor auto-resolved`),
      h.span.key("awaiting").class(staging.conflicts_awaiting_operator > 0 ? "text-warn" : "").children(
        `${num(staging.conflicts_awaiting_operator)} awaiting operator`,
      ),
    ),
  );
};

export const SyncConflictList = <M>(h: Html.H<M>, { busy, onAction, readOnly = false, resolveConflictProjection, staging }: {
  readonly busy: boolean;
  readonly onAction: OnAction<M>;
  readonly resolveConflictProjection: DispatchStateActionProjection | null;
  readonly readOnly?: boolean | undefined;
  readonly staging: DispatchStateSyncReadModel["staging"];
}) => {
  if (!staging?.conflicts.length) return null;
  return h.div.class("mt-3").children(
    h.div.key("title").class("mb-1.5 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children("Conflicts awaiting operator"),
    h.ul.key("list").class("m-0 grid gap-1.5 p-0").children(
      staging.conflicts.map((path) =>
        h.li.key(path).class("flex min-w-0 items-center justify-between gap-2 border border-warn/40 bg-warn/10 px-2.5 py-2").children(
          h.span.key("path").class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-xs text-warn").attr("title", path).children(path),
          !readOnly
            ? SyncProjectedButton(h, {
              action: "syncResolveConflict",
              busy,
              icon: Check(h, { size: 12 }),
              onAction,
              projection: resolveConflictProjection,
              children: "Resolve",
            }).key("resolve")
            : null,
        )
      ),
    ),
  );
};

export const SyncStalenessCard = <M>(h: Html.H<M>, { busy, cancelProjection, onAction, readOnly = false, staleness }: {
  readonly busy: boolean;
  readonly cancelProjection: DispatchStateActionProjection | null;
  readonly onAction: OnAction<M>;
  readonly readOnly?: boolean | undefined;
  readonly staleness: DispatchStateSyncReadModel["staleness"];
}) => {
  if (!staleness.stale) return null;
  return h.div.class("mt-3 border border-warn/40 bg-warn/10 p-3 text-xs text-warn").children(
    h.div.key("head").class("flex flex-wrap items-center justify-between gap-2").children(
      h.span.key("message").children(staleness.blocker?.message || "Validated staging is stale."),
      staleness.revalidate_action_id && !readOnly
        ? SyncProjectedButton(h, {
          action: "syncRevalidate",
          busy,
          icon: X(h, { size: 12 }),
          onAction,
          projection: cancelProjection,
          children: "Cancel stale sync",
        }).key("cancel")
        : null,
    ),
    h.div.key("stats").class("mt-2 grid grid-cols-2 gap-2").children(
      StatCard(h, { label: "Validated upstream", value: shortId(staleness.validated_upstream || "unknown") }).key("validated"),
      StatCard(h, { label: "Observed upstream", value: shortId(staleness.observed_upstream || "unknown") }).key("observed"),
    ),
  );
};

export const SyncPublicationCard = <M>(h: Html.H<M>, { sync }: { readonly sync: DispatchStateSyncReadModel }) => {
  const publication = sync.publication;
  if (!publication) return null;
  return h.div.class("mt-3 border border-up/40 bg-up/10 p-3").children(
    h.div.key("title").class("mb-2 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.08em] text-up").children(
      Check(h, { size: 12 }),
      " Publication record",
    ),
    h.div.key("stats").class("grid grid-cols-2 gap-2 @[760px]:grid-cols-4").children(
      StatCard(h, { label: "Prior head", value: shortId(publication.prior_head) }).key("prior"),
      StatCard(h, { label: "New head", value: shortId(publication.new_head) }).key("new"),
      StatCard(h, { label: "Knowledge intake", value: knowledgeIntakeLabel(sync), wrap: true }).key("intake"),
      StatCard(h, { label: "Series pushed", value: num(sync.pr_reconciliation.pushed) }).key("pushed"),
    ),
    h.div.key("note").class("mt-1.5 text-[11px] text-dim").children(
      (publication.remote_application_id
        ? `Remote application ${publication.remote_application_id}${publication.knowledge_intake ? " · " : ""}`
        : "") +
        (publication.knowledge_intake ? `${pluralize(publication.knowledge_intake.skipped_prs, "archived PR")} skipped` : ""),
    ),
  );
};

export interface SyncActionProjections {
  start: DispatchStateActionProjection | null;
  resolveConflict: DispatchStateActionProjection | null;
  publish: DispatchStateActionProjection | null;
  cancel: DispatchStateActionProjection | null;
  recover: DispatchStateActionProjection | null;
}

export function syncActionProjections(harnessState: HarnessStateViewModel | null): SyncActionProjections {
  return {
    start: harnessStateAction(harnessState, "sync.start"),
    resolveConflict: harnessStateAction(harnessState, "sync.resolve_conflict"),
    publish: harnessStateAction(harnessState, "sync.publish"),
    cancel: harnessStateAction(harnessState, "sync.cancel"),
    recover: harnessStateAction(harnessState, "sync.recover"),
  };
}

type SyncControlIcon = typeof Database;

interface SyncControl {
  readonly action: DashboardAction;
  readonly label: string;
  readonly icon: SyncControlIcon;
  readonly projection: DispatchStateActionProjection | null;
  readonly tone?: "primary" | "danger";
  readonly note?: string;
}

export const SyncActionsGrid = <M>(h: Html.H<M>, { busy, compact = false, onAction, projections }: {
  readonly busy: boolean;
  readonly compact?: boolean | undefined;
  readonly onAction: OnAction<M>;
  readonly projections: SyncActionProjections;
}) => {
  // Recovery needs an explicit operator choice, so the single sync.recover
  // projection renders as two buttons: resume (safe default, keeps staging)
  // and discard (destructive, cancels the sync and throws away staged work).
  const controls: ReadonlyArray<SyncControl> = [
    { action: "syncStart", label: "Start sync", icon: Database, projection: projections.start, tone: "primary" },
    { action: "syncResolveConflict", label: "Resolve conflict", icon: Check, projection: projections.resolveConflict },
    { action: "syncPublish", label: "Publish", icon: Check, projection: projections.publish, tone: "primary" },
    { action: "syncCancel", label: "Cancel", icon: X, projection: projections.cancel, tone: "danger" },
    { action: "syncRecover", label: "Recover · Resume", icon: RotateCcw, projection: projections.recover, note: "Resumes from the last durable stage and preserves staging (safe default)." },
    { action: "syncRecoverDiscard", label: "Recover · Discard", icon: Ban, projection: projections.recover, tone: "danger", note: "Cancels the sync and discards staged work." },
  ];
  return h.div.class(`mt-4 grid gap-2 ${compact ? "grid-cols-1" : "@[760px]:grid-cols-3"}`).attr("aria-label", "Canonical sync actions").children(
    controls.map((control) =>
      h.div.key(control.action).class("border border-line bg-card p-2").children(
        SyncProjectedButton(h, {
          action: control.action,
          busy,
          icon: control.icon(h, { size: 13 }),
          onAction,
          projection: control.projection,
          tone: control.tone,
          children: control.label,
        }).key("button"),
        h.div.key("note").class("mt-1.5 text-[10px] text-dim").children(
          control.note ?? control.projection?.expected_transition ?? "Missing server projection",
        ),
        !control.projection?.enabled && control.projection?.blocked_by.length
          ? h.div.key("blocked").class("mt-1 text-[10px] text-warn").children(
            control.projection.blocked_by.map((blocker) => blocker.message || prettyStatus(blocker.code)).join("; "),
          )
          : null,
      )
    ),
  );
};

export const SyncStagePipeline = <M>(h: Html.H<M>, { lastKnownStage, onSelectStage, orientation = "horizontal", status }: {
  readonly lastKnownStage?: SyncStageId | undefined;
  readonly onSelectStage: (stage: SyncStageId) => M;
  readonly orientation?: "horizontal" | "vertical" | undefined;
  readonly status: DispatchStateSyncStatus;
}) => {
  const states = syncStageStates(status, lastKnownStage);
  return h.div.class(`pipeline${orientation === "vertical" ? " pipeline-vertical" : ""}`).children(
    SYNC_STAGES.flatMap((stage, index) => {
      const state = states[stage.id];
      const node = h.button
        .key(stage.id)
        .class("pipeline-node cursor-pointer text-left hover:border-line2 hover:bg-raised")
        .on("click", onSelectStage(stage.id))
        .attr("title", `Open ${stage.label.toLowerCase()} stage detail`)
        .attr("type", "button")
        .children(
          h.span.key("label").class("pipeline-node-label").children(stage.label),
          h.span.key("value").class(`pipeline-node-value ${syncStageTone(state)}`).children(state === "done" ? "✓" : String(index + 1)),
        );
      return index < SYNC_STAGES.length - 1
        ? [node, h.div.key(`${stage.id}-connector`).attr("aria-hidden", "true").class("pipeline-connector")]
        : [node];
    }),
  );
};
