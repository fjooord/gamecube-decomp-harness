/**
 * What an operator action does, decided from the dashboard and the form
 * before anything is sent: the confirmation it needs, the request it makes,
 * and what the app does around it. It is the decision half of the React
 * App's runAction; the App's Commands do the I/O.
 */
import { formBody } from "@/lib/api";
import type { Dashboard, FormState, JsonObject } from "@/lib/format";
import type { DashboardAction } from "@/pages/workspace/_lib/types";
import { harnessStateAction, harnessStateReadModel } from "@/pages/workspace/_lib/model";
import type { ConfirmActionRequest } from "@/components/app/_components/ConfirmActionOverlay";
import { KNOWLEDGE_CONTROL_ACTION_IDS, KNOWLEDGE_CONTROL_ENDPOINTS } from "./projectedKnowledgeControls";
import { RUN_CONTROL_ACTION_IDS, RUN_CONTROL_ENDPOINTS } from "./projectedRunControls";
import { SYNC_CONTROL_ACTION_IDS, SYNC_CONTROL_ENDPOINTS, syncConfirmationMessage, syncControlRequestPatch } from "./projectedSyncControls";

/**
 * Multi-step server operations tracked by process.operation. Starting one
 * opens the details rail on the Logs tab, so the activity card and live
 * output are in view the moment the work starts.
 */
const OPERATION_ACTIONS: ReadonlySet<DashboardAction> = new Set<DashboardAction>([
  "syncStart", "syncResolveConflict", "syncPublish", "syncCancel", "syncRecover", "syncRecoverDiscard", "syncRevalidate",
  "knowledgeProcess", "syncGit", "indexPrs", "checkpoint", "qa", "qaRepair", "reconcile", "splitPlan", "preparePr",
  "prepareLocalPr", "prepareLocalBatch", "openPr", "openDraftBatch", "openAllPrs",
]);

const HARNESS_ACTIONS: ReadonlySet<DashboardAction> = new Set<DashboardAction>(["start", "runStart", "runResume", "startWork", "harnessPause"]);

/** A request with its JSON body. `withCommandId` adds a fresh commandId when it is sent (the harness run and pause commands). */
export interface ActionPost {
  readonly url: string;
  readonly body: JsonObject;
  readonly withCommandId: boolean;
}

export type ActionStep =
  | { readonly _tag: "Refresh" }
  | { readonly _tag: "Post"; readonly post: ActionPost }
  | { readonly _tag: "Refuse"; readonly reason: string }
  | { readonly _tag: "Nothing" };

export interface ActionPlan {
  readonly action: DashboardAction;
  /** Ask the operator first; null runs at once. */
  readonly confirm: ConfirmActionRequest | null;
  readonly step: ActionStep;
  readonly openLogs: boolean;
  readonly clearRunDetails: boolean;
}

const POST_ENDPOINTS: Partial<Record<DashboardAction, string>> = {
  runHardStop: RUN_CONTROL_ENDPOINTS.runHardStop,
  runCancel: "/api/run/cancel",
  runRecover: "/api/run/recover",
  checkpoint: "/api/run/checkpoint",
  qa: "/api/pr/qa",
  qaRepair: "/api/pr/qa-repair",
  reconcile: "/api/pr/reconcile",
  splitPlan: "/api/pr/split-plan",
  preparePr: "/api/pr/prepare",
  syncPrs: "/api/prs/sync",
  prepareLocalPr: "/api/prs/prepare-local",
  prepareLocalBatch: "/api/prs/prepare-local-batch",
  openPr: "/api/prs/open",
  openDraftBatch: "/api/prs/open-batch",
  openAllPrs: "/api/prs/open-all",
};

const BATCH_ACTIONS: ReadonlySet<DashboardAction> = new Set<DashboardAction>(["prepareLocalBatch", "openDraftBatch"]);

export function planAction(
  action: DashboardAction,
  payload: JsonObject | undefined,
  dashboard: Dashboard | null,
  form: FormState,
): ActionPlan {
  const harnessState = harnessStateReadModel(dashboard);
  const runActionId = RUN_CONTROL_ACTION_IDS[action];
  const runAction = runActionId ? harnessStateAction(harnessState, runActionId) : null;
  const knowledgeActionId = KNOWLEDGE_CONTROL_ACTION_IDS[action];
  const knowledgeAction = knowledgeActionId ? harnessStateAction(harnessState, knowledgeActionId) : null;
  const syncAction: DashboardAction = action === "syncGit" || action === "indexPrs" ? "syncStart" : action;
  const syncActionId = SYNC_CONTROL_ACTION_IDS[syncAction];
  const projectedSync = syncActionId ? harnessStateAction(harnessState, syncActionId) : null;

  let confirm: ConfirmActionRequest | null = null;
  if (runAction?.confirmation_required) {
    confirm = { message: `${runActionId}?\n\n${runAction.expected_transition}`, confirmLabel: "Confirm", tone: "danger" };
  } else if (projectedSync?.confirmation_required) {
    const message = syncConfirmationMessage(syncAction, harnessState?.sync ?? null) ?? `${syncActionId}?\n\n${projectedSync.expected_transition}`;
    confirm = syncAction === "syncRecover"
      ? { message, confirmLabel: "Resume sync", tone: "primary" }
      : syncAction === "syncRecoverDiscard"
        ? { message, confirmLabel: "Discard staged work", tone: "danger" }
        : syncAction === "syncPublish"
          ? { message, confirmLabel: "Publish", tone: "primary" }
          : { message, confirmLabel: "Confirm", tone: "danger" };
  } else if (knowledgeAction?.confirmation_required) {
    confirm = { message: `${knowledgeActionId}?\n\n${knowledgeAction.expected_transition}`, confirmLabel: "Confirm", tone: "danger" };
  } else if (action === "openPr") {
    const seriesName = String(payload?.prBranch || "this series");
    confirm = {
      message: `Publish a draft PR upstream for series "${seriesName}"?\n\nThis will create the draft PR on GitHub.`,
      confirmLabel: "Open draft PR",
      tone: "primary",
    };
  }

  const body: JsonObject = { ...formBody(form, dashboard), ...payload };
  if (runAction?.subject_id) body.runId = runAction.subject_id;
  if (runAction?.confirmation_required) body.confirmed = true;
  if (projectedSync?.subject_id && harnessState?.sync?.workflow_id === projectedSync.subject_id) body.syncId = projectedSync.subject_id;
  if (projectedSync?.confirmation_required) body.confirmed = true;
  Object.assign(body, syncControlRequestPatch(syncAction));

  const post = (url: string, extra: JsonObject = {}, withCommandId = false): ActionStep => ({ _tag: "Post", post: { url, body: { ...body, ...extra }, withCommandId } });

  let step: ActionStep;
  if (action === "refresh") {
    step = { _tag: "Refresh" };
  } else if (HARNESS_ACTIONS.has(action)) {
    const canonicalState = harnessState?.state;
    step = canonicalState
      ? post(action === "harnessPause" ? "/api/harness/pause" : "/api/harness/run", {
        gameId: canonicalState.identity.game_id,
        expectedRevision: canonicalState.identity.revision,
      }, true)
      : { _tag: "Refuse", reason: "Run Initial Sync before requesting work." };
  } else if (knowledgeActionId) {
    const endpoint = KNOWLEDGE_CONTROL_ENDPOINTS[action];
    step = endpoint ? post(endpoint) : { _tag: "Refuse", reason: `No endpoint is configured for ${action}` };
  } else if (syncActionId) {
    const endpoint = SYNC_CONTROL_ENDPOINTS[syncAction];
    step = endpoint ? post(endpoint) : { _tag: "Refuse", reason: `No endpoint is configured for ${action}` };
  } else {
    const endpoint = POST_ENDPOINTS[action];
    step = endpoint ? post(endpoint, BATCH_ACTIONS.has(action) ? { batchLimit: 3 } : {}) : { _tag: "Nothing" };
  }

  return { action, confirm, step, openLogs: OPERATION_ACTIONS.has(action), clearRunDetails: action === "runCancel" };
}
