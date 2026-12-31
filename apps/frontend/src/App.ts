/**
 * The App root: it owns the route, the run form, the selected game's config
 * and dashboard stream, the style settings, the rails and the operator
 * actions, and renders either the games dashboard or a game workspace (the
 * sidebar, one section page, the details rail). Section pages and the rail
 * load lazily; they get the shared state as WorkspacePageProps and ask for
 * changes with WorkspacePageEvents.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";
import { ConfirmActionOverlay } from "@/components/app/_components/ConfirmActionOverlay";
import { GrainOverlay } from "@/components/app/_components/GrainOverlay";
import { planAction, type ActionPlan, type ActionPost } from "@/components/app/_lib/actionPlan";
import { clampDetailsWidth } from "@/components/app/_lib/railState";
import { runConfigurationFormPatch, saveRunSettings, schedulingForWorkers } from "@/components/app/_lib/runSettings";
import { JournalState, journalKey, journalStatus, journalStream } from "@/components/app/journal";
import { BrowserLocation, DashboardEvents, DevReloads, dashboardQueryString, fetchDashboardEffect, type DashboardTick } from "@/components/app/browser";
import {
  DashboardActionSchema,
  DashboardValue,
  DetailsTabSchema,
  FormPatchValue,
  GrainSettingsPatchValue,
  ImprovedModeSchema,
  JsonObjectValue,
  RunDetailsValue,
  UiConfigValue,
  WorkModeSchema,
} from "@/domain/values";
import { fetchJsonEffect, postJson } from "@/lib/api";
import { FormState, type Dashboard, type JsonObject, type RunDetails, type UiConfig } from "@/lib/api-types";
import { asObject, numberValue } from "@/lib/format";
import { GrainSettings, normalizeGrainSettings, saveGrainSettings } from "@/lib/styleSettings";
import { fromPromise } from "@/lib/run";
import { DashboardPage } from "@/pages/dashboard/DashboardPage";
import { WorkspaceSidebar } from "@/pages/workspace/_components/WorkspaceSidebar";
import { deriveHarnessView } from "@/pages/workspace/_lib/model";
import type { WorkspacePageProps, WorkspaceRoute } from "@/pages/workspace/_lib/page";
import { ErrorStrip } from "@/pages/workspace/layout";
import { AppRoute, type WorkspaceSection } from "@/routing";

// ---------------------------------------------------------------------------
// The section pages and the details rail, each in a chunk of its own.
// ---------------------------------------------------------------------------

const OverviewPage = Component.lazy("OverviewPage", () => import("@/pages/workspace/overview/OverviewPage").then((m) => m.OverviewPage));
const JournalPage = Component.lazy("JournalPage", () => import("@/pages/workspace/harness/JournalPage").then((m) => m.JournalPage));
const HarnessPage = Component.lazy("HarnessPage", () => import("@/pages/workspace/harness/HarnessPage").then((m) => m.HarnessPage));
const ReviewsPage = Component.lazy("ReviewsPage", () => import("@/pages/workspace/reviews/ReviewsPage").then((m) => m.ReviewsPage));
const StandardsPage = Component.lazy("StandardsPage", () => import("@/pages/workspace/standards/StandardsPage").then((m) => m.StandardsPage));
const KnowledgePage = Component.lazy("KnowledgePage", () => import("@/pages/workspace/knowledge/KnowledgePage").then((m) => m.KnowledgePage));
const AgentsPage = Component.lazy("AgentsPage", () => import("@/pages/workspace/agents/AgentsPage").then((m) => m.AgentsPage));
const TracePage = Component.lazy("TracePage", () => import("@/pages/workspace/trace/TracePage").then((m) => m.TracePage));
const SettingsPage = Component.lazy("SettingsPage", () => import("@/pages/workspace/settings/SettingsPage").then((m) => m.SettingsPage));
const StylePage = Component.lazy("StylePage", () => import("@/pages/workspace/style/StylePage").then((m) => m.StylePage));
const DetailsRail = Component.lazy("DetailsRail", () => import("@/components/details-rail/DetailsRail").then((m) => m.DetailsRail));

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** What the entry read from the browser before the first paint. */
const AppProps = Schema.Struct({
  initialRoute: AppRoute,
  journalRange: Schema.optionalKey(Schema.String),
  initialForm: FormState,
  initialGrainSettings: GrainSettings,
  initialSidebarCollapsed: Schema.Boolean,
  initialDetailsCollapsed: Schema.Boolean,
  initialDetailsWidth: Schema.Number,
});
type AppProps = typeof AppProps.Type;

const ActionPlanValue = Schema.declare(
  (value: unknown): value is ActionPlan => typeof value === "object" && value !== null && "step" in value,
  { identifier: "ActionPlan" },
);

const AppModel = Schema.Struct({
  journal: Schema.optionalKey(JournalState),
  route: AppRoute,
  form: FormState,
  config: Schema.NullOr(UiConfigValue),
  dashboard: Schema.NullOr(DashboardValue),
  /** The operator action in flight. */
  action: Schema.NullOr(DashboardActionSchema),
  errorMessage: Schema.String,
  sidebarCollapsed: Schema.Boolean,
  detailsCollapsed: Schema.Boolean,
  detailsWidth: Schema.Number,
  detailsResizing: Schema.Boolean,
  improvedMode: ImprovedModeSchema,
  improvedPage: Schema.Number,
  workMode: WorkModeSchema,
  runDetails: Schema.NullOr(RunDetailsValue),
  loadingRunDetails: Schema.Boolean,
  detailsTabRequest: Schema.NullOr(Schema.Struct({ nonce: Schema.Number, tab: DetailsTabSchema })),
  grainSettings: GrainSettings,
  /** The action that waits for the operator's confirmation. */
  pendingConfirm: Schema.NullOr(ActionPlanValue),
  /** The run configuration last copied into the form, so a snapshot copies it once. */
  appliedConfigSignature: Schema.String,
});
type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  LoadedConfig: { config: UiConfigValue },
  FailedLoadConfig: { reason: Schema.String },
  ReceivedDashboard: { dashboard: DashboardValue },
  ReceivedJournal: { journal: JournalState },
  RequestedRange: { range: Schema.String },
  ReceivedDashboardTick: { elapsedMs: Schema.optionalKey(Schema.Number), lastWorkerStateAgeMs: Schema.optionalKey(Schema.NullOr(Schema.Number)) },
  FailedDashboardStream: { reason: Schema.String },
  ChangedLocation: { route: AppRoute },
  ReceivedDevReload: {},
  // A page, the rail, the sidebar or the dashboard asked for it.
  RequestedNavigate: { route: AppRoute },
  RequestedAction: { action: DashboardActionSchema, payload: Schema.optionalKey(JsonObjectValue) },
  RequestedForm: { patch: FormPatchValue },
  RequestedGrainSettings: { patch: GrainSettingsPatchValue },
  RequestedImprovedMode: { mode: ImprovedModeSchema },
  RequestedImprovedPage: { page: Schema.Number },
  RequestedWorkMode: { mode: WorkModeSchema },
  RequestedRunDetails: {},
  RequestedReviewState: { branch: Schema.String, subState: Schema.String },
  RequestedOpenGame: { gameId: Schema.String },
  // The rail's frame.
  RequestedCollapsedRail: { collapsed: Schema.Boolean },
  StartedResizeRail: {},
  RequestedWidthRail: { width: Schema.Number },
  EndedResizeRail: {},
  // The sidebar and the error strip.
  ClickedSidebarToggle: { collapsed: Schema.Boolean },
  ClickedSection: { section: Schema.String },
  ClickedAllGames: {},
  ClickedDismissError: {},
  // The confirmation overlay.
  ClickedConfirm: {},
  ClickedCancelConfirm: {},
  PressedEscape: {},
  // Command results.
  SucceededSendAction: {},
  FailedSendAction: { reason: Schema.String },
  FailedRefreshDashboard: { reason: Schema.String },
  SucceededFetchRunDetails: { details: RunDetailsValue },
  FailedFetchRunDetails: { reason: Schema.String },
  SucceededSendReviewState: {},
  FailedSendReviewState: { reason: Schema.String },
});
export type AppMessage = typeof AppMessage.Type;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const reasonOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);

export class LoadConfig extends Command.Service<LoadConfig>()("app/LoadConfig", {
  args: { gameId: Schema.optionalKey(Schema.String) },
  success: AppMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ gameId }) =>
    fetchJsonEffect<UiConfig>(gameId ? `/api/config?gameId=${encodeURIComponent(gameId)}` : "/api/config").pipe(
      Effect.match({
        onSuccess: (config) => AppMessage.LoadedConfig({ config }),
        onFailure: (error) => AppMessage.FailedLoadConfig({ reason: reasonOf(error) }),
      }),
    )));
}

class RefreshDashboard extends Command.Service<RefreshDashboard>()("app/RefreshDashboard", {
  args: { search: Schema.String },
  success: AppMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ search }) =>
    fetchDashboardEffect(search).pipe(
      Effect.match({
        onSuccess: (dashboard) => AppMessage.ReceivedDashboard({ dashboard }),
        onFailure: (error) => AppMessage.FailedRefreshDashboard({ reason: reasonOf(error) }),
      }),
    )));
}

class SendAction extends Command.Service<SendAction>()("app/SendAction", {
  args: { url: Schema.String, body: JsonObjectValue, withCommandId: Schema.Boolean },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ url, body, withCommandId }) =>
    fromPromise(() => postJson(url, withCommandId ? { ...body, commandId: crypto.randomUUID() } : body)).pipe(
      Effect.match({
        onSuccess: () => AppMessage.SucceededSendAction(),
        onFailure: (error) => AppMessage.FailedSendAction({ reason: reasonOf(error.cause ?? error) }),
      }),
    )));
}

class FetchRunDetails extends Command.Service<FetchRunDetails>()("app/FetchRunDetails", {
  args: { search: Schema.String, runId: Schema.String },
  success: AppMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ search, runId }) => {
    const params = new URLSearchParams(search);
    params.set("runId", runId);
    return fetchJsonEffect<RunDetails>(`/api/run/details?${params}`).pipe(
      Effect.match({
        onSuccess: (details) => AppMessage.SucceededFetchRunDetails({ details }),
        onFailure: (error) => AppMessage.FailedFetchRunDetails({ reason: reasonOf(error) }),
      }),
    );
  }));
}

class SendReviewState extends Command.Service<SendReviewState>()("app/SendReviewState", {
  args: { body: JsonObjectValue },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ body }) =>
    fromPromise(() => postJson("/api/prs/review-state", body)).pipe(
      Effect.match({
        onSuccess: () => AppMessage.SucceededSendReviewState(),
        onFailure: (error) => AppMessage.FailedSendReviewState({ reason: reasonOf(error.cause ?? error) }),
      }),
    )));
}

export class PushRoute extends Command.Service<PushRoute>()("app/PushRoute", { args: { route: AppRoute } }) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const location = yield* BrowserLocation;
    return ({ route }: { readonly route: AppRoute }) => location.push(route);
  }));
}

class ReloadPage extends Command.Service<ReloadPage>()("app/ReloadPage", { args: {} }) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const location = yield* BrowserLocation;
    return () => location.reload;
  }));
}

/**
 * Start loading the Overview page's chunk once the app is up: "Open Game"
 * lands there, so the click then mounts it at once (the React build had it in
 * its one bundle). preload never rejects.
 */
export const PreloadOverviewPage = Command.make("PreloadOverviewPage", { args: {} }, () =>
  Effect.sync(() => {
    void OverviewPage.preload();
  }).pipe(Effect.as(Component.noop)));

export const SaveRunSettings = Command.make("SaveRunSettings", { args: { form: FormState }, mode: "switch" }, ({ form }) =>
  Effect.sync(() => saveRunSettings(form)).pipe(Effect.as(Component.noop)));

const SaveGrainSettings = Command.make("SaveGrainSettings", { args: { settings: GrainSettings }, mode: "switch" }, ({ settings }) =>
  Effect.sync(() => saveGrainSettings(settings)).pipe(Effect.as(Component.noop)));

/** Persist one rail setting, as railState.ts did: "1"/"0" flags and the width in px. */
const SaveRailSetting = Command.make("SaveRailSetting", { args: { key: Schema.String, value: Schema.String }, group: ["key"], mode: "switch" }, ({ key, value }) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // The rails still work if storage is unavailable.
    }
  }).pipe(Effect.as(Component.noop)));

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const routeGameId = (route: AppRoute): string | undefined => (route.kind === "workspace" ? route.gameId : undefined);

const dashboardSearch = (form: FormState) => dashboardQueryString(form);

/** The dashboard of the form's game, once its config is in and it matches the route's game. */
const currentDashboard = (model: AppModel): Dashboard | null => {
  const gameId = routeGameId(model.route);
  return model.config && model.dashboard?.game?.id === model.form.gameId && (!gameId || gameId === model.form.gameId) ? model.dashboard : null;
};

const formAfterConfig = (current: FormState, loaded: UiConfig): FormState => {
  const gameDefaults = asObject(loaded.gameDefaults);
  const dashboardDefaults = asObject(gameDefaults.dashboard);
  const sandboxDefaults = asObject(gameDefaults.sandbox);
  return {
    ...current,
    ...schedulingForWorkers(current.maxWorkers),
    gameId: loaded.defaultGameId,
    usePathOverrides: false,
    repoRoot: loaded.defaultRepoRoot,
    stateDir: loaded.defaultStateDir,
    graphDbPath: loaded.defaultGraphDbPath,
    processName: String(gameDefaults.processName || current.processName),
    goalValue: Number(dashboardDefaults.goalValue || current.goalValue),
    agentTimeoutSeconds: numberValue(dashboardDefaults.agentTimeoutSeconds, current.agentTimeoutSeconds),
    sandboxProfile: String(sandboxDefaults.default_profile || current.sandboxProfile),
  };
};

const applyTick = (dashboard: Dashboard | null, tick: DashboardTick): Dashboard | null =>
  dashboard
    ? {
      ...dashboard,
      runSummary: {
        ...dashboard.runSummary,
        elapsedMs: Number.isFinite(Number(tick.elapsedMs)) ? Number(tick.elapsedMs) : dashboard.runSummary.elapsedMs,
        lastWorkerStateAgeMs: tick.lastWorkerStateAgeMs ?? dashboard.runSummary.lastWorkerStateAgeMs,
      },
    }
    : dashboard;

/**
 * deriveHarnessView of the last inputs: the view re-renders on every App
 * message, and the derived view only changes with the dashboard, the config
 * or the form, so one entry, compared by identity, is enough.
 */
let lastHarnessView: { readonly dashboard: Dashboard | null; readonly config: UiConfig | null; readonly form: FormState; readonly view: WorkspacePageProps["view"] } | null = null;
const harnessViewOf = (dashboard: Dashboard | null, config: UiConfig | null, form: FormState) => {
  if (lastHarnessView?.dashboard === dashboard && lastHarnessView.config === config && lastHarnessView.form === form) return lastHarnessView.view;
  const view = deriveHarnessView(dashboard, config, form);
  lastHarnessView = { dashboard, config, form, view };
  return view;
};

/** The CSS variables of the style settings' softening and bevel. */
const styleSofteningVars = (settings: GrainSettings): Html.Style => {
  const { background, borders, font, icons } = settings.softening;
  const bevelStrength = settings.cssBevel.enabled ? settings.cssBevel.strength : 0;
  return {
    "--style-soften-background-mix": `${background * 6}%`,
    "--style-soften-border-mix": `${borders * 12}%`,
    "--style-soften-font-glow": `${font * 0.22}px`,
    "--style-soften-font-mix": `${font * 7}%`,
    "--style-bevel-depth": `${settings.cssBevel.depth * bevelStrength}px`,
    "--style-bevel-highlight-alpha": String(settings.cssBevel.highlight * bevelStrength * 0.26),
    "--style-bevel-shadow-alpha": String(settings.cssBevel.shadow * bevelStrength * 0.34),
    "--style-bevel-text-highlight-alpha": String(settings.cssBevel.text * bevelStrength * 0.12),
    "--style-bevel-text-shadow-alpha": String(settings.cssBevel.text * bevelStrength * 0.18),
    "--style-soften-icon-blur": `${icons * 0.08}px`,
    "--style-soften-icon-glow": `${icons * 0.28}px`,
    "--style-soften-icon-opacity": String(1 - icons * 0.04),
  };
};

const styleEffectClass = (settings: GrainSettings): string =>
  settings.cssBevel.enabled && settings.cssBevel.strength > 0 ? "style-bevel-enabled" : "";

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

const AppDef = Html.component({
  name: "App",
  props: AppProps,
  model: AppModel,
  message: AppMessage,
});

/** The `$` of an update case, for the helpers below that build its steps. */
type Up = Component.Update<AppModel, AppMessage, never, AppProps>;
/** A helper's step: it may run any of the App's Commands. */
type Out = Component.Step<AppModel, AppMessage, never, LoadConfig | RefreshDashboard | SendAction | PushRoute>;

// Release the previous trace as soon as its subscription changes, even offline.
const changeRoute = ($: Up, route: AppRoute) => {
  const { journal } = $.model;
  const key = journalKey(route);
  return journal && journal.key !== key
    ? $.evolve({ route, journal: { key, range: journal.range, snapshot: null, offline: false } })
    : $.evolve({ route });
};

/** Go to a route: push its URL and, when its game changes, reload the config. */
const navigate = ($: Up, route: AppRoute): Out => {
  const gameChanged = needsConfig($.model, route);
  const next = changeRoute($, route).run(PushRoute.make({ route }));
  return gameChanged
    ? next.evolve({ config: null, runDetails: null, errorMessage: "" }).run(LoadConfig.make(gameIdArgs(route)))
    : next;
};

/**
 * Whether a route needs the config loaded again: its game differs from the
 * route's before, unless the config in hand is already that game's (Open Game
 * from the games dashboard, whose config is the default game's). Skipping the
 * reload saves a request and a "Loading selected game" paint.
 */
const needsConfig = (model: AppModel, route: AppRoute): boolean => {
  if (model.journal) return false;
  const gameId = routeGameId(route);
  if (gameId === routeGameId(model.route)) return false;
  return !(gameId !== undefined && model.config !== null && model.config.defaultGameId === gameId && model.form.gameId === gameId);
};

const gameIdArgs = (route: AppRoute) => {
  const gameId = routeGameId(route);
  return gameId === undefined ? {} : { gameId };
};

/** Run a planned action: open the logs for an operation, mark it busy, and send it. */
const runPlan = ($: Up, plan: ActionPlan): Out => {
  const opened = plan.openLogs
    ? $.evolve({
      pendingConfirm: null,
      detailsCollapsed: false,
      detailsTabRequest: (current) => ({ nonce: (current?.nonce ?? 0) + 1, tab: "logs" as const }),
    }).run(SaveRailSetting.make({ key: "detailsCollapsed", value: "0" }))
    : $.evolve({ pendingConfirm: null });
  const busy = opened.evolve({ action: plan.action, errorMessage: "", runDetails: (current) => (plan.clearRunDetails ? null : current) });
  switch (plan.step._tag) {
    case "Refresh":
      return busy.run(RefreshDashboard.make({ search: dashboardSearch($.model.form) })).evolve({ action: null });
    case "Post":
      return busy.run(SendAction.make(postArgs(plan.step.post)));
    case "Refuse":
      return busy.evolve({ action: null, errorMessage: plan.step.reason });
    case "Nothing":
      return busy.evolve({ action: null });
  }
};

const postArgs = (post: ActionPost) => ({ url: post.url, body: post.body, withCommandId: post.withCommandId });

const withForm = ($: Up, form: FormState, extra: Partial<AppModel> = {}): Out =>
  $.evolve({ ...extra, form }).run(SaveRunSettings.make({ form }));

export const AppNoDeps = AppDef.make({
  init: ($) => {
    const range = $.props.journalRange;
    const initial = $.set({
      ...(range === undefined ? {} : { journal: { range, key: journalKey($.props.initialRoute), snapshot: null, offline: false } }),
      route: $.props.initialRoute,
      form: $.props.initialForm,
      config: null,
      dashboard: null,
      action: null,
      errorMessage: "",
      sidebarCollapsed: $.props.initialSidebarCollapsed,
      detailsCollapsed: $.props.initialDetailsCollapsed,
      detailsWidth: $.props.initialDetailsWidth,
      detailsResizing: false,
      improvedMode: "confirmed",
      improvedPage: 0,
      workMode: "active",
      runDetails: null,
      loadingRunDetails: false,
      detailsTabRequest: null,
      grainSettings: $.props.initialGrainSettings,
      pendingConfirm: null,
      appliedConfigSignature: "",
    });
    return range === undefined ? initial.run(LoadConfig.make(gameIdArgs($.props.initialRoute))).run(PreloadOverviewPage.make({})) : initial;
  },
  update: {
    LoadedConfig: ($, { config }) => withForm($, formAfterConfig($.model.form, config), { config }),
    FailedLoadConfig: ($, { reason }) => $.evolve({ errorMessage: reason }),
    ReceivedJournal: ($, { journal }) => journal.key === journalKey($.model.route) && journal.range === $.model.journal?.range
      ? $.evolve({ journal }) : $.model,
    RequestedRange: ($, { range }) => $.model.journal
      ? $.evolve({ journal: { ...$.model.journal, range, snapshot: null } }) : $.model,
    ReceivedDashboard: ($, { dashboard }) => {
      const forGame = currentDashboard({ ...$.model, dashboard });
      const run = forGame?.status.run;
      const patch = runConfigurationFormPatch(run);
      const signature = patch ? `${String(run?.id || "")}:${JSON.stringify(run?.inputs?.configuration_snapshot)}` : null;
      if (!patch || !signature || signature === $.model.appliedConfigSignature) return $.evolve({ dashboard });
      return withForm($, { ...$.model.form, ...patch }, { dashboard, appliedConfigSignature: signature });
    },
    ReceivedDashboardTick: ($, tick) => $.evolve({ dashboard: (current) => applyTick(current, tick) }),
    FailedDashboardStream: ($, { reason }) => $.evolve({ errorMessage: reason }),
    ChangedLocation: ($, { route }) => {
      const gameChanged = needsConfig($.model, route);
      const next = changeRoute($, route);
      return gameChanged ? next.evolve({ config: null, runDetails: null, errorMessage: "" }).run(LoadConfig.make(gameIdArgs(route))) : next;
    },
    ReceivedDevReload: ($) => $.run(ReloadPage.make({})),
    RequestedNavigate: ($, { route }) => navigate($, route),
    RequestedOpenGame: ($, { gameId }) => navigate($, { kind: "workspace", section: "overview", gameId }),
    ClickedSection: ($, { section }) => navigate($, { kind: "workspace", section: section as WorkspaceSection, ...gameIdArgs($.model.route) }),
    ClickedAllGames: ($) => navigate($, { kind: "dashboard" }),
    RequestedAction: ($, { action, payload }) => {
      const plan = planAction(action, payload, currentDashboard($.model), $.model.form);
      return plan.confirm ? $.evolve({ pendingConfirm: plan }) : runPlan($, plan);
    },
    ClickedConfirm: ($) => {
      const plan = $.model.pendingConfirm;
      return plan ? runPlan($, plan) : $.model;
    },
    ClickedCancelConfirm: ($) => $.evolve({ pendingConfirm: null }),
    PressedEscape: ($) => $.evolve({ pendingConfirm: null }),
    SucceededSendAction: ($) => $.evolve({ action: null }).run(RefreshDashboard.make({ search: dashboardSearch($.model.form) })),
    FailedSendAction: ($, { reason }) => $.evolve({ action: null, errorMessage: reason }),
    FailedRefreshDashboard: ($, { reason }) => $.evolve({ errorMessage: reason }),
    RequestedForm: ($, { patch }) => withForm($, { ...$.model.form, ...patch }),
    RequestedGrainSettings: ($, { patch }) => {
      const current = $.model.grainSettings;
      const settings = normalizeGrainSettings({
        ...current,
        ...patch,
        softening: { ...current.softening, ...(patch.softening ?? {}) },
        svgNormal: { ...current.svgNormal, ...(patch.svgNormal ?? {}) },
        cssBevel: { ...current.cssBevel, ...(patch.cssBevel ?? {}) },
      });
      return $.evolve({ grainSettings: settings }).run(SaveGrainSettings.make({ settings }));
    },
    RequestedImprovedMode: ($, { mode }) => $.evolve({ improvedMode: mode }),
    RequestedImprovedPage: ($, { page }) => $.evolve({ improvedPage: page }),
    RequestedWorkMode: ($, { mode }) => $.evolve({ workMode: mode }),
    RequestedRunDetails: ($) => {
      const runId = String(asObject(currentDashboard($.model)?.status?.run).id || "");
      if (!runId || $.model.loadingRunDetails) return $.model;
      return $.evolve({ loadingRunDetails: true }).run(FetchRunDetails.make({ search: dashboardSearch($.model.form), runId }));
    },
    SucceededFetchRunDetails: ($, { details }) => $.evolve({ runDetails: details, loadingRunDetails: false }),
    FailedFetchRunDetails: ($, { reason }) => $.evolve({ loadingRunDetails: false, errorMessage: reason }),
    RequestedReviewState: ($, { branch, subState }) =>
      $.run(SendReviewState.make({ body: { ...reviewBody($.model), prBranch: branch, subState } })),
    SucceededSendReviewState: ($) => $.run(RefreshDashboard.make({ search: dashboardSearch($.model.form) })),
    FailedSendReviewState: ($, { reason }) => $.evolve({ errorMessage: reason }),
    RequestedCollapsedRail: ($, { collapsed }) =>
      $.evolve({ detailsCollapsed: collapsed }).run(SaveRailSetting.make({ key: "detailsCollapsed", value: collapsed ? "1" : "0" })),
    StartedResizeRail: ($) => $.evolve({ detailsResizing: true }),
    RequestedWidthRail: ($, { width }) => $.evolve({ detailsWidth: clampDetailsWidth(width) }),
    EndedResizeRail: ($) =>
      $.evolve({ detailsResizing: false }).run(SaveRailSetting.make({ key: "detailsWidth", value: String($.model.detailsWidth) })),
    ClickedSidebarToggle: ($, { collapsed }) =>
      $.evolve({ sidebarCollapsed: collapsed }).run(SaveRailSetting.make({ key: "sidebarCollapsed", value: collapsed ? "1" : "0" })),
    ClickedDismissError: ($) => $.evolve({ errorMessage: "" }),
  },
  subscriptions: ({ model }) => {
    const enabled = model.config !== null && Boolean(model.form.gameId || (model.form.repoRoot && model.form.stateDir));
    const intervalMs = model.config?.dashboardStreamIntervalMs || 2500;
    return [
      model.journal !== undefined &&
      Subscription.make("journal", [journalKey(model.route), model.journal.range], ([key, range]) =>
        journalStream(key, range).pipe(Stream.map((journal) => AppMessage.ReceivedJournal({ journal })))),
      enabled &&
      Subscription.make("dashboard", `${dashboardSearch(model.form)}|${intervalMs}`, (key) => {
        const [search = "", interval = "2500"] = key.split("|");
        return Stream.unwrap(Effect.gen(function* () {
          const events = yield* DashboardEvents;
          return events.events(search, Number(interval));
        })).pipe(
          Stream.map((event) =>
            event._tag === "Snapshot"
              ? AppMessage.ReceivedDashboard({ dashboard: event.dashboard })
              : event._tag === "Tick"
                ? AppMessage.ReceivedDashboardTick(tickFields(event.tick))
                : AppMessage.FailedDashboardStream({ reason: event.reason })),
        );
      }),
      Subscription.make("location", "popstate", () =>
        Stream.unwrap(Effect.gen(function* () {
          const location = yield* BrowserLocation;
          return location.changes;
        })).pipe(
          Stream.map((route) => AppMessage.ChangedLocation({ route })),
        )),
      model.config?.hotReload === true &&
      Subscription.make("dev-reload", "dev-events", () =>
        Stream.unwrap(Effect.gen(function* () {
          const dev = yield* DevReloads;
          return dev.reloads;
        })).pipe(Stream.map(() => AppMessage.ReceivedDevReload()))),
      model.pendingConfirm !== null &&
      HtmlSubscription.onDocument("keydown", ({ key }) => (key === "Escape" ? AppMessage.PressedEscape() : undefined), { preventDefault: true }),
    ];
  },
  view: (h, model) => {
    const config = model.config;
    const dashboard = currentDashboard(model);
    const busy = model.action !== null;
    const route = model.route;
    const gameId = routeGameId(route);
    const overlays = [
      model.pendingConfirm?.confirm
        ? ConfirmActionOverlay(h, {
          request: model.pendingConfirm.confirm,
          onCancel: AppMessage.ClickedCancelConfirm(),
          onConfirm: AppMessage.ClickedConfirm(),
        })
        : null,
      GrainOverlay(h, { settings: model.grainSettings }),
    ];

    if (!model.journal && route.kind === "workspace" && (!config || model.form.gameId !== gameId || !dashboard)) {
      return h.main.class("p-4").children(h.p.attr("role", "status").children(model.errorMessage || "Loading selected game…"));
    }

    if (route.kind === "dashboard") {
      return h.main
        .class(`app-shell ${styleEffectClass(model.grainSettings)} grid h-screen min-h-[620px] bg-ink text-fg max-[780px]:block max-[780px]:min-h-0`)
        .style({ ...styleSofteningVars(model.grainSettings), "--app-grid-columns": "minmax(0,1fr)", "--app-grid-columns-medium": "minmax(0,1fr)" })
        .children(
          DashboardPage(h, {
            busy,
            config,
            dashboard,
            errorMessage: model.errorMessage,
            onRefresh: AppMessage.RequestedAction({ action: "refresh" }),
            onDismissError: AppMessage.ClickedDismissError(),
            onOpenGame: (id) => AppMessage.RequestedOpenGame({ gameId: id }),
          }),
          ...overlays,
        );
    }

    // Fixed-length rail tracks (min() resolves to a length) so the
    // grid-template-columns transition can interpolate; minmax() tracks cannot.
    const railWidth = "min(300px, 26vw)";
    const sidebarTrack = model.sidebarCollapsed ? "52px" : railWidth;
    // The details track yields before the center track drops below 480px.
    const detailsRailWidth = `min(${model.detailsWidth}px, 56vw, calc(100vw - ${sidebarTrack} - 480px))`;
    const journal = model.journal;
    const status = journal && journalStatus(journal);
    const pageProps: WorkspacePageProps = {
      ...(journal ? { journal } : {}),
      route,
      form: model.form,
      config,
      dashboard,
      view: harnessViewOf(dashboard, config, model.form),
      busy,
      grainSettings: model.grainSettings,
      improvedMode: model.improvedMode,
      improvedPage: model.improvedPage,
      workMode: model.workMode,
      runDetails: model.runDetails,
      loadingRunDetails: model.loadingRunDetails,
    };

    return h.main
      .class(`app-shell ${styleEffectClass(model.grainSettings)} ${model.detailsResizing ? "app-shell-resizing" : ""} ${status ? "grid-rows-[max-content]" : ""} grid h-screen min-h-[620px] bg-ink text-fg max-[1180px]:h-auto max-[780px]:block max-[780px]:min-h-0`)
      .style({
        ...styleSofteningVars(model.grainSettings),
        "--app-grid-columns": `${sidebarTrack} minmax(0, 1fr) ${model.detailsCollapsed ? "52px" : detailsRailWidth}`,
        "--app-grid-columns-medium": `${model.sidebarCollapsed ? "52px" : "min(300px, 38vw)"} minmax(0, 1fr)`,
        "--details-rail-width": detailsRailWidth,
      })
      .children(
        status ? h.div.attr("role", "status")
          .class(`col-span-full border-b border-line2 bg-ink px-4 py-1.5 text-center text-base font-bold tabular-nums ${status.tone}`)
          .children(status.label) : null,
        WorkspaceSidebar(h, {
          journal: Boolean(journal),
          collapsed: model.sidebarCollapsed,
          route,
          onCollapsedChange: (collapsed) => AppMessage.ClickedSidebarToggle({ collapsed }),
          onSection: (section) => AppMessage.ClickedSection({ section }),
          onDashboard: AppMessage.ClickedAllGames(),
        }),
        h.section.class("flex min-w-0 flex-col overflow-hidden bg-panel").children(
          ErrorStrip(h, { error: journal?.offline ? "Connection lost. Showing the last reading. Retrying…" : model.errorMessage, onDismiss: AppMessage.ClickedDismissError() }),
          SectionPage(h, route, pageProps),
        ),
        DetailsRail(h, {
          props: { ...pageProps, collapsed: model.detailsCollapsed, tabRequest: model.detailsTabRequest },
          onEmit: {
            ...pageOnEmit,
            RequestedCollapsed: ({ collapsed }) => AppMessage.RequestedCollapsedRail({ collapsed }),
            StartedResize: () => AppMessage.StartedResizeRail(),
            RequestedWidth: ({ width }) => AppMessage.RequestedWidthRail({ width }),
            EndedResize: () => AppMessage.EndedResizeRail(),
          },
          fallback: () => h.aside.class("details-rail min-w-0 border-l border-line2 bg-ink"),
        }),
        ...overlays,
      );
  },
});

const tickFields = (tick: DashboardTick) => ({
  ...(tick.elapsedMs === undefined ? {} : { elapsedMs: tick.elapsedMs }),
  ...(tick.lastWorkerStateAgeMs === undefined ? {} : { lastWorkerStateAgeMs: tick.lastWorkerStateAgeMs }),
});

/** The fields every action body carries (formBody), for the review-state request. */
const reviewBody = (model: AppModel): JsonObject => {
  const run = asObject(currentDashboard(model)?.status?.run);
  const body: JsonObject = { ...model.form, runId: String(run.id || "") };
  if (!model.form.usePathOverrides) {
    delete body.repoRoot;
    delete body.stateDir;
    delete body.graphDbPath;
  }
  return body;
};

const pageOnEmit = {
  RequestedRange: ({ range }: { readonly range: string }) => AppMessage.RequestedRange({ range }),
  RequestedNavigate: ({ route }: { readonly route: AppRoute }) => AppMessage.RequestedNavigate({ route }),
  RequestedAction: ({ action, payload }: { readonly action: typeof DashboardActionSchema.Type; readonly payload?: JsonObject }) =>
    AppMessage.RequestedAction(payload === undefined ? { action } : { action, payload }),
  RequestedForm: ({ patch }: { readonly patch: Partial<FormState> }) => AppMessage.RequestedForm({ patch }),
  RequestedGrainSettings: ({ patch }: { readonly patch: typeof GrainSettingsPatchValue.Type }) => AppMessage.RequestedGrainSettings({ patch }),
  RequestedImprovedMode: ({ mode }: { readonly mode: typeof ImprovedModeSchema.Type }) => AppMessage.RequestedImprovedMode({ mode }),
  RequestedImprovedPage: ({ page }: { readonly page: number }) => AppMessage.RequestedImprovedPage({ page }),
  RequestedWorkMode: ({ mode }: { readonly mode: typeof WorkModeSchema.Type }) => AppMessage.RequestedWorkMode({ mode }),
  RequestedRunDetails: () => AppMessage.RequestedRunDetails(),
  RequestedReviewState: ({ branch, subState }: { readonly branch: string; readonly subState: string }) =>
    AppMessage.RequestedReviewState({ branch, subState }),
};

const PageFallback = <M>(h: Html.H<M>) => (result: { readonly _tag: string }) =>
  result._tag === "Failure" ? h.p.attr("role", "status").class("p-4").children("Couldn't load this page.") : h.div.class("contents");

const SectionPage = (h: Html.H<AppMessage>, route: WorkspaceRoute, props: WorkspacePageProps) => {
  const child = { key: route.section, props, onEmit: pageOnEmit, fallback: PageFallback(h) };
  if (props.journal && route.section !== "style") return JournalPage(h, child);
  switch (route.section) {
    case "standards": return StandardsPage(h, child);
    case "agents": return AgentsPage(h, child);
    case "trace": return TracePage(h, child);
    case "knowledge": return KnowledgePage(h, child);
    case "style": return StylePage(h, child);
    case "settings": return SettingsPage(h, child);
    case "harness": return HarnessPage(h, child);
    case "reviews": return ReviewsPage(h, child);
    case "overview": return OverviewPage(h, child);
  }
};

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LoadConfig.layer, RefreshDashboard.layer, SendAction.layer, FetchRunDetails.layer, SendReviewState.layer, PushRoute.layer, ReloadPage.layer).pipe(
      Layer.provideMerge(Layer.mergeAll(BrowserLocation.layerBrowser, DashboardEvents.layerBrowser, DevReloads.layerBrowser)),
    ),
  ),
);
