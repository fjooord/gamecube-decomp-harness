/**
 * Schemas for the app's props: the big JSON views the server sends (the
 * dashboard, the run details, the derived harness view) cross between
 * components as they are, checked by a shallow guard and kept by identity,
 * as the Core viewers pass their trace spans. The small closed values have
 * real Schemas.
 */
import { Schema } from "effect";
import type { Dashboard, JsonObject, RunDetails, UiConfig, FormState } from "@/lib/api-types";
import type { GrainSettingsPatch } from "@/lib/styleSettings";
import type { HarnessView } from "@/pages/workspace/_lib/types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The dashboard snapshot of the selected game, from /api/dashboard and its stream. */
export const DashboardValue = Schema.declare((value: unknown): value is Dashboard => isRecord(value), { identifier: "Dashboard" });

/** /api/config: the defaults of the selected game. */
export const UiConfigValue = Schema.declare((value: unknown): value is UiConfig => isRecord(value), { identifier: "UiConfig" });

/** /api/run/details of the current run. */
export const RunDetailsValue = Schema.declare((value: unknown): value is RunDetails => isRecord(value), { identifier: "RunDetails" });

/** The harness view the app derives from the dashboard, the config and the form (deriveHarnessView). */
export const HarnessViewValue = Schema.declare((value: unknown): value is HarnessView => isRecord(value), { identifier: "HarnessView" });

/** Any JSON object, kept by identity. */
export const JsonObjectValue = Schema.declare((value: unknown): value is JsonObject => isRecord(value), { identifier: "JsonObject" });

/** Some fields of the run form, to merge into it. */
export const FormPatchValue = Schema.declare((value: unknown): value is Partial<FormState> => isRecord(value), { identifier: "FormPatch" });

/** Some style settings, to merge into them (normalizeGrainSettings). */
export const GrainSettingsPatchValue = Schema.declare((value: unknown): value is GrainSettingsPatch => isRecord(value), { identifier: "GrainSettingsPatch" });

/** The action names of the dashboard's run, sync, knowledge and PR controls (DashboardAction). */
export const DashboardActionSchema = Schema.Literals([
  "refresh", "syncGit", "indexPrs", "init", "harnessPause", "runStart", "runResume", "runHardStop", "runCancel", "runRecover",
  "syncStart", "syncResolveConflict", "syncPublish", "syncCancel", "syncRecover", "syncRecoverDiscard", "syncRevalidate",
  "knowledgeProcess", "start", "startWork", "checkpoint", "qa", "qaRepair", "reconcile", "splitPlan", "preparePr", "syncPrs",
  "prepareLocalPr", "prepareLocalBatch", "openPr", "openDraftBatch", "openAllPrs",
]);

export const ImprovedModeSchema = Schema.Literals(["confirmed", "tentative"]);
export const WorkModeSchema = Schema.Literals(["active", "epoch"]);
export const DetailsTabSchema = Schema.Literals(["logs", "process", "run"]);
