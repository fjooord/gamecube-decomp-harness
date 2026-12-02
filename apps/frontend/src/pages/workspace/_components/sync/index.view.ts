// generated from src/pages/workspace/_components/sync/index.tsx@5db3a1ac98b52eba8dea5a39d45771ccdf0130be5ca00fe03e0a1a7bb222a9af
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { ago, num, shortId } from "@/lib/format"
import type { DispatchStateRepoSyncReadModel, DispatchStateSyncReadModel, DispatchStateSyncStatus } from "@/pages/workspace/_lib/types"
import { StatCard } from "../../../../components/primitives.view.ts"

// TODO(port:V-CHILD) SyncProjectedButton: the library component <Button> from @/components/primitives needs a library rule
// TODO(port:V-CHILD) SyncStatusTag: the library component <AlertTriangle> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncIntakeStats: the library component <AlertTriangle> from @/icons needs a library rule
// TODO(port:V-CHILD) RepoSyncIdleCard: the library component <Database> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncIngestStepMarker: the library component <Check> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncIngestStepCard: the child <SyncIngestStepMarker> is not an E1 view of this file
// TODO(port:V-CHILD) SyncIngestFlow: the library component <AlertTriangle> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncConflictList: the library component <Check> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncStalenessCard: the library component <X> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncPublicationCard: the library component <Check> from @/icons needs a library rule
// TODO(port:V-CHILD) SyncActionsGrid: the library component <Ban> from @/icons needs a library rule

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

// A React aria-, data- or booleanish value: booleans render as "true" and "false".
const viewAria = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))

// React's style rule: a number gets px, except on a unitless property, and an empty value is left out.
const unitless = new Set(["animationIterationCount","aspectRatio","borderImageOutset","borderImageSlice","borderImageWidth","boxFlex","boxFlexGroup","boxOrdinalGroup","columnCount","columns","flex","flexGrow","flexPositive","flexShrink","flexNegative","flexOrder","gridArea","gridRow","gridRowEnd","gridRowSpan","gridRowStart","gridColumn","gridColumnEnd","gridColumnSpan","gridColumnStart","fontWeight","lineClamp","lineHeight","opacity","order","orphans","scale","tabSize","widows","zIndex","zoom","fillOpacity","floodOpacity","stopOpacity","strokeDasharray","strokeDashoffset","strokeMiterlimit","strokeOpacity","strokeWidth"])
const viewStyle = (style: object | null | undefined): Html.Style => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(style ?? {})) {
    if (value === null || value === undefined || typeof value === "boolean" || value === "") continue
    out[name] = typeof value === "number" && value !== 0 && !unitless.has(name) && !name.startsWith("--")
      ? `${value}px`
      : String(value).trim()
  }
  return out as Html.Style
}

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

export function syncStageTone(state: SyncStageState): string {
  if (state === "done") return "text-up";
  if (state === "current") return "text-warn";
  return "text-dim";
}

function progressPercent(applied: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((applied / total) * 100)));
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${num(count)} ${count === 1 ? singular : plural}`;
}

export const RepoSyncStats = <M>(h: Html.H<M>, { repoSync }: { repoSync: DispatchStateRepoSyncReadModel | null }) => {
  return (
    h.div.class("grid grid-cols-2 gap-2 @[760px]:grid-cols-4").children(StatCard(h, { label: "Harness head", value: h.span.attr("title", viewAttr(repoSync?.head ?? undefined)).children(viewChild(repoSync?.head ? shortId(repoSync.head) : "-")) }), StatCard(h, { label: "Upstream", value: h.span.attr("title", viewAttr(repoSync?.upstream_anchor ?? undefined)).children(viewChild(repoSync?.upstream_ref
              ? `${repoSync.upstream_ref} @ ${repoSync.local_upstream_sha ? shortId(repoSync.local_upstream_sha) : "-"}`
              : "-")) }), StatCard(h, { label: "Behind", tone: repoSync?.behind_count === null || !repoSync
            ? "text-dim"
            : repoSync.behind_count > 0
              ? "text-warn"
              : "text-up", value: !repoSync || repoSync.behind_count === null
            ? "unknown"
            : repoSync.behind_count === 0
              ? "up to date"
              : `${num(repoSync.behind_count)} commits behind` }), StatCard(h, { label: "Last synced", value: repoSync?.last_synced_at ? `${ago(repoSync.last_synced_at)} ago` : "-" }))
  );
}

export const SyncKnowledgeProgress = <M>(h: Html.H<M>, {
  knowledgeJobs,
  upstreamOpen,
}: {
  knowledgeJobs: DispatchStateSyncReadModel["knowledge_jobs"];
  upstreamOpen: number | null;
}) => {
  if (!knowledgeJobs || knowledgeJobs.jobs_total <= 0) return null;
  if (knowledgeJobs.discord.jobs_total > 0) {
    return (
      h.div.class("mt-3 grid gap-3 border border-line bg-card p-3").children(SyncKnowledgeProgressRow(h, { jobs: knowledgeJobs.prs, label: `INGESTING PRS: ${knowledgeJobs.prs.jobs_succeeded}/${knowledgeJobs.prs.jobs_total}`, progressLabel: "PR ingestion", trailing: upstreamOpen !== null ? `${upstreamOpen} open upstream` : null }), SyncKnowledgeProgressRow(h, { jobs: knowledgeJobs.discord, label: `DISCORD: ${knowledgeJobs.discord.jobs_succeeded}/${knowledgeJobs.discord.jobs_total} batches`, progressLabel: "Discord ingestion", trailing: null }))
    );
  }
  const percent = progressPercent(knowledgeJobs.jobs_succeeded, knowledgeJobs.jobs_total);
  return (
    h.div.class("mt-3 border border-line bg-card p-3").children(h.div.class("mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(h.span.children("Ingesting PRs: ", viewChild(knowledgeJobs.jobs_succeeded), "/", viewChild(knowledgeJobs.jobs_total)), viewChild(upstreamOpen !== null ? h.span.class("text-soft").children(viewChild(upstreamOpen), " open upstream") : null)), h.div.attr("aria-label", viewAria(`PR ingestion ${percent}%`) as Html.Attributes["aria-label"]).attr("aria-valuemax", "100").attr("aria-valuemin", "0").attr("aria-valuenow", viewAria(percent) as Html.Attributes["aria-valuenow"]).class("h-1.5 overflow-hidden bg-raised").attr("role", "progressbar").children(h.div.class("h-full bg-up").style(viewStyle({ width: `${percent}%` }))), h.div.class("mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim").children(h.span.children(viewChild(knowledgeJobs.jobs_processing), " processing"), viewChild(knowledgeJobs.jobs_failed > 0 ? h.span.class("text-down").children(viewChild(knowledgeJobs.jobs_failed), " failed") : null)))
  );
}

export const SyncKnowledgeProgressRow = <M>(h: Html.H<M>, {
  jobs,
  label,
  progressLabel,
  trailing,
}: {
  jobs: { jobs_total: number; jobs_succeeded: number; jobs_processing: number; jobs_failed: number };
  label: string;
  progressLabel: string;
  trailing: string | null;
}) => {
  const percent = progressPercent(jobs.jobs_succeeded, jobs.jobs_total);
  return (
    h.div.children(h.div.class("mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(h.span.children(viewChild(label)), viewChild(trailing ? h.span.class("text-soft").children(viewChild(trailing)) : null)), h.div.attr("aria-label", viewAria(`${progressLabel} ${percent}%`) as Html.Attributes["aria-label"]).attr("aria-valuemax", "100").attr("aria-valuemin", "0").attr("aria-valuenow", viewAria(percent) as Html.Attributes["aria-valuenow"]).class("h-1.5 overflow-hidden bg-raised").attr("role", "progressbar").children(h.div.class("h-full bg-up").style(viewStyle({ width: `${percent}%` }))), h.div.class("mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim").children(h.span.children(viewChild(jobs.jobs_processing), " processing"), viewChild(jobs.jobs_failed > 0 ? h.span.class("text-down").children(viewChild(jobs.jobs_failed), " failed") : null)))
  );
}

export const SyncStagingProgress = <M>(h: Html.H<M>, { staging }: { staging: DispatchStateSyncReadModel["staging"] }) => {
  if (!staging) return null;
  return (
    h.div.class("mt-3 border border-line bg-card p-3").children(h.div.class("mb-1.5 flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.08em] text-dim").children(h.span.children("Staging progress"), h.span.class("text-soft").children(viewChild(pluralize(staging.commits_behind, "upstream commit")), " merged")), h.div.class("mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim").children(h.span.children(viewChild(num(staging.minor_auto_resolved_count)), " minor auto-resolved"), h.span.class(viewAttr(staging.conflicts_awaiting_operator > 0 ? "text-warn" : "")).children(viewChild(num(staging.conflicts_awaiting_operator)), " awaiting operator")))
  );
}

export const SyncStagePipeline = <M>(h: Html.H<M>, {
  lastKnownStage,
  onSelectStage,
  orientation = "horizontal",
  status,
}: {
  lastKnownStage?: SyncStageId;
  onSelectStage: (stage: string) => M;
  orientation?: "horizontal" | "vertical";
  status: DispatchStateSyncStatus;
}) => {
  const states = syncStageStates(status, lastKnownStage);
  return (
    h.div.class(`pipeline${orientation === "vertical" ? " pipeline-vertical" : ""}`).children(viewChild(SYNC_STAGES.map((stage, index) => {
        const state = states[stage.id];
        return (
          [h.button.class("pipeline-node cursor-pointer text-left hover:border-line2 hover:bg-raised").on("click", () => onSelectStage(stage.id)).attr("title", viewAttr(`Open ${stage.label.toLowerCase()} stage detail`)).attr("type", "button").children(h.span.class("pipeline-node-label").children(viewChild(stage.label)), h.span.class(`pipeline-node-value ${syncStageTone(state)}`).children(viewChild(state === "done" ? "✓" : index + 1))), viewChild(index < SYNC_STAGES.length - 1 ? h.div.attr("aria-hidden", "true").class("pipeline-connector") : null)].flat()
        );
      })))
  );
}
