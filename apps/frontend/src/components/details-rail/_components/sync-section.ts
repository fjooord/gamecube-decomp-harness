/** The rail's Sync subtabs: the knowledge-agent config, or the sync status and its actions. */
import type { Html } from "@effect/ui/html";
import { Field, MiniRows, SelectField } from "@/components/primitives";
import { shortId, type FormState } from "@/lib/format";
import {
  RepoSyncIdleCard,
  SyncActionsGrid,
  SyncConflictList,
  SyncStalenessCard,
  SyncStatusTag,
  syncActionProjections,
} from "@/pages/workspace/_components/sync";
import type { DashboardAction, HarnessView } from "@/pages/workspace/_lib/types";
import type { SubTab } from "../_lib/workflow-subtabs";
import { ConfigCard, twoColumnConfigFieldClass } from "./config-card";

export const SyncSection = <M>(h: Html.H<M>, { busy, form, mode, onAction, onForm, view }: {
  readonly busy: boolean;
  readonly form: FormState;
  readonly mode: SubTab;
  readonly onAction: (action: DashboardAction) => M;
  readonly onForm: (patch: Partial<FormState>) => M;
  readonly view: HarnessView;
}) => {
  const harnessState = view.harnessState;
  const sync = harnessState?.sync ?? null;
  const repoSync = harnessState?.repo_sync ?? null;
  const projections = syncActionProjections(harnessState);

  if (mode === "config") {
    return h.div.class("grid gap-3 p-3").children(
      ConfigCard(h, {
        label: "Knowledge Agents",
        children: [
          h.div.class("grid grid-cols-1 gap-2").children(
            Field(h, {
              className: twoColumnConfigFieldClass,
              label: "Provider",
              onInput: (value) => onForm({ syncProvider: value }),
              value: form.syncProvider,
            }),
            Field(h, {
              className: twoColumnConfigFieldClass,
              label: "Model",
              onInput: (value) => onForm({ syncModel: value }),
              value: form.syncModel,
            }),
            SelectField(h, {
              className: twoColumnConfigFieldClass,
              label: "Thinking",
              onChange: (value) => onForm({ syncThinking: value }),
              options: ["xhigh", "high", "medium", "low"],
              value: form.syncThinking,
            }),
            SelectField(h, {
              className: twoColumnConfigFieldClass,
              label: "Ingest parallelism",
              onChange: (value) => onForm({ syncIngestConcurrency: Number(value) }),
              options: [1, 2, 4, 6, 8, 12, 16],
              title: "How many merged PRs the sync ingests at once (librarian/intake agents run one per PR).",
              value: form.syncIngestConcurrency,
            }),
          ),
          h.p.class("mb-0 mt-3 border-t border-line pt-3 text-[11px] leading-4 text-soft").children(
            "Applies to the librarian and intake agents the next time a sync starts or resumes.",
          ),
        ],
      }),
      sync
        ? MiniRows(h, {
          rows: [
            { label: "Intake", value: sync.intake.knowledge_only ? "knowledge only" : "source + knowledge" },
            { label: "Upstream", value: repoSync?.upstream_ref ?? "-" },
            { label: "From", title: sync.intake.upstream_from, value: shortId(sync.intake.upstream_from) },
            { label: "To", title: sync.intake.upstream_to, value: shortId(sync.intake.upstream_to) },
          ],
        })
        : null,
    );
  }

  return h.div.class("p-3").children(
    h.div.class("mb-3").children(SyncStatusTag(h, { repoSync, sync })),
    sync
      ? [
        SyncActionsGrid(h, { busy, compact: true, onAction, projections }),
        SyncConflictList(h, { busy, onAction, resolveConflictProjection: projections.resolveConflict, staging: sync.staging }),
        SyncStalenessCard(h, { busy, cancelProjection: projections.cancel, onAction, staleness: sync.staleness }),
      ]
      : RepoSyncIdleCard(h, { busy, onAction, repoSync, startProjection: projections.start }),
  );
};
