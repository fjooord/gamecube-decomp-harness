/**
 * The Harness page: the Run, Sync and History views, the epoch and sync
 * stage detail pages, the review and summary sub-pages, and the agents
 * browser. A component with the workspace page contract (props
 * WorkspacePageProps, events WorkspacePageEvents).
 *
 * It owns whether the agents browser is open and which agent it shows, the
 * last sync stage it saw (React kept it in a ref), and the epoch whose run
 * details it asked for. A route to an attempt opens the browser on that
 * attempt (React: the useEffect on the route).
 */
import { Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema, Stream } from "effect";
import { OperationActivity } from "@/components/details-rail/_components/operation-activity";
import { Button, PageHeader, PanelSection } from "@/components/primitives";
import { DashboardActionSchema } from "@/domain/values";
import { asObject, text } from "@/lib/format";
import { isSyncStageId, SYNC_STAGES, syncStageForStatus, type SyncStageId } from "@/pages/workspace/_components/sync";
import { prettyStatus } from "@/pages/workspace/_lib/model";
import { WorkspacePageEvents, type WorkspacePageProps, WorkspacePageProps as WorkspacePagePropsSchema, workspaceRoute } from "@/pages/workspace/_lib/page";
import { type HarnessDetail, HarnessDetail as HarnessDetailSchema, type HarnessSubPage, HarnessSubPage as HarnessSubPageSchema, workflowTabForSubPage } from "@/routing";
import { AgentsBrowser } from "./components/agents-browser/AgentsBrowser";
import { ReviewSubPage } from "./components/ReviewSubPage";
import { EpochDetailPage, epochNeedsRunDetails } from "./details/epoch";
import { SyncStageDetailPage } from "./details/sync-stage";
import { harnessRoute } from "./route";
import { RunHistoryPage } from "./subphases/history";
import { RunModePage } from "./subphases/run";
import { SyncModePage } from "./subphases/sync";
import { HarnessSummary } from "./summary";

const SyncStageSchema = Schema.Literals(SYNC_STAGES.map((stage) => stage.id));

export const HarnessPageModel = Schema.Struct({
  agentsOpen: Schema.Boolean,
  selectedAgentId: Schema.String,
  /** The last stage seen for a sync workflow, kept while the status maps to no stage (blocked, cancelled). */
  lastSync: Schema.Struct({ workflowId: Schema.String, stage: SyncStageSchema }),
  /** The epoch whose missing run details the page already asked for. */
  epochLoadAttemptedFor: Schema.String,
});
export type HarnessPageModel = typeof HarnessPageModel.Type;

export const HarnessPageMessage = UiSchema.TaggedEnum({
  ClickedAgentsToggle: {},
  ClickedHarnessView: { sub: HarnessSubPageSchema },
  ClickedEpochNavigation: { detail: Schema.NullOr(HarnessDetailSchema) },
  ClickedSyncStage: { stage: SyncStageSchema },
  ClickedBackToSync: {},
  ClickedLoadRunDetails: {},
  ClickedDashboardAction: { action: DashboardActionSchema },
  ClickedReviewState: { branch: Schema.String, subState: Schema.String },
  ChangedHarnessRoute: { attemptId: Schema.NullOr(Schema.String) },
  ObservedSyncStage: { workflowId: Schema.String, stage: SyncStageSchema },
  NeededEpochRunDetails: { epochId: Schema.String },
  RequestedWorkModeTables: { mode: Schema.Literals(["active", "epoch"]) },
  SelectedAgentTables: { workerStateId: Schema.String },
  RequestedRunDetailsAgents: {},
  RequestedEpochAgents: { epochId: Schema.String },
  SelectedWorkerStateAgents: { workerStateId: Schema.String },
});
export type HarnessPageMessage = typeof HarnessPageMessage.Type;

const HarnessPageDef = Html.component({
  name: "HarnessPage",
  props: WorkspacePagePropsSchema,
  model: HarnessPageModel,
  message: HarnessPageMessage,
  events: WorkspacePageEvents,
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const currentSub = (props: WorkspacePageProps): HarnessSubPage => workspaceRoute(props.route).harnessSub ?? props.view.recommendedSub;

/** The sync stage the views show as current, given what the page last saw. */
export const lastKnownSyncStage = (props: WorkspacePageProps, model: HarnessPageModel, fallback: SyncStageId): SyncStageId => {
  const sync = props.view.harnessState?.sync ?? null;
  if (!sync) return model.lastSync.stage;
  const current = syncStageForStatus(sync.status);
  if (current) return current;
  return model.lastSync.workflowId === sync.workflow_id ? model.lastSync.stage : fallback;
};

const runIdOf = (props: WorkspacePageProps) => text(asObject(props.dashboard?.status?.run).id, text(props.runDetails?.runId));

/** The epoch detail page's epoch, when the route shows one. */
const routeEpoch = (props: WorkspacePageProps): string | null => {
  const route = workspaceRoute(props.route);
  const detail = route.harnessDetail;
  return detail?.kind === "epoch" && workflowTabForSubPage(currentSub(props)) === "run" ? detail.id : null;
};

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

const HARNESS_VIEWS = [
  { sub: "run", label: "Run" },
  { sub: "sync", label: "Sync" },
  { sub: "artifacts", label: "History" },
] as const;

const HarnessContent = HarnessPageDef.fragment((h, model: HarnessPageModel, sub: HarnessSubPage) => {
  const props = h.props;
  const detail = workspaceRoute(props.route).harnessDetail;
  const tab = workflowTabForSubPage(sub);
  const onAction = (action: typeof DashboardActionSchema.Type) => HarnessPageMessage.ClickedDashboardAction({ action });
  const activity = OperationActivity(h, { props: { dashboard: props.dashboard } });
  if (detail && tab) {
    if (detail.kind === "epoch" && tab === "run") {
      return EpochDetailPage(h, {
        dashboard: props.dashboard,
        epochId: detail.id,
        loadingRunDetails: props.loadingRunDetails,
        runDetails: props.runDetails,
        onNavigate: (next) => HarnessPageMessage.ClickedEpochNavigation({ detail: next ?? null }),
        onLoadRunDetails: HarnessPageMessage.ClickedLoadRunDetails(),
      });
    }
    if (detail.kind === "stage" && tab === "sync") {
      return SyncStageDetailPage(h, {
        activity,
        busy: props.busy,
        lastKnownStage: lastKnownSyncStage(props, model, isSyncStageId(detail.id) ? detail.id : "requested"),
        onAction,
        onBack: HarnessPageMessage.ClickedBackToSync(),
        stage: detail.id,
        view: props.view,
      });
    }
  }
  if (sub === "summary") return HarnessSummary(h, { view: props.view });
  if (sub === "artifacts") return RunHistoryPage(h, { dashboard: props.dashboard, view: props.view });
  if (sub === "run") {
    return RunModePage(h, {
      dashboard: props.dashboard,
      form: props.form,
      runId: runIdOf(props),
      view: props.view,
      workMode: props.workMode,
      onWorkMode: (mode) => HarnessPageMessage.RequestedWorkModeTables({ mode }),
      onSelectAgent: (workerStateId) => HarnessPageMessage.SelectedAgentTables({ workerStateId }),
    });
  }
  if (sub === "sync") {
    return SyncModePage(h, {
      activity,
      busy: props.busy,
      lastKnownStage: lastKnownSyncStage(props, model, "requested"),
      onSelectStage: (stage) => HarnessPageMessage.ClickedSyncStage({ stage }),
      view: props.view,
    });
  }
  if (sub === "review") {
    return ReviewSubPage(h, {
      busy: props.busy,
      onSetReviewState: (branch, subState) => HarnessPageMessage.ClickedReviewState({ branch, subState }),
      view: props.view,
    });
  }
  return PanelSection(h, {
    children: h.div.class("grid gap-1 text-sm").children(
      h.span.key("phase-label").class("text-dim").children("Phase"),
      h.span.key("phase").class("text-fg").children(prettyStatus(props.view.canonicalPhase || "pr")),
      h.span.key("subphase-label").class("mt-2 text-dim").children("Subphase"),
      h.span.key("subphase").class("text-fg").children(prettyStatus(props.view.canonicalSubphase || "active")),
    ),
  });
});

const harnessPageView = HarnessPageDef.view((h, model) => {
  const props = h.props;
  const sub = currentSub(props);
  return h.div.class("contents").children(
    PageHeader(h, {
      kicker: props.view.game?.displayName ?? "No game selected",
      right: Button(h, {
        onClick: HarnessPageMessage.ClickedAgentsToggle(),
        title: model.agentsOpen ? "Return to run" : "View agents",
        type: "button",
        children: model.agentsOpen ? "Run" : "Agents",
      }),
      title: "Harness",
    }).key("header"),
    h.div.key("body").class("@container grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4").children(
      h.nav.key("views").attr("aria-label", "Harness views").class("flex flex-wrap gap-2").children(
        HARNESS_VIEWS.map((item) =>
          Button(h, {
            onClick: HarnessPageMessage.ClickedHarnessView({ sub: item.sub }),
            tone: sub === item.sub ? "primary" : undefined,
            type: "button",
            children: item.label,
          }).key(item.sub)
        ),
      ),
      model.agentsOpen
        ? AgentsBrowser(h, {
          props: {
            dashboard: props.dashboard,
            form: props.form,
            loadingRunDetails: props.loadingRunDetails,
            runDetails: props.runDetails,
            view: props.view,
            selectedWorkerStateId: model.selectedAgentId,
          },
          onEmit: {
            RequestedRunDetails: () => HarnessPageMessage.RequestedRunDetailsAgents(),
            RequestedEpoch: ({ epochId }) => HarnessPageMessage.RequestedEpochAgents({ epochId }),
            SelectedWorkerState: ({ workerStateId }) => HarnessPageMessage.SelectedWorkerStateAgents({ workerStateId }),
          },
        })
        : HarnessContent(h, model, sub).key(`content:${sub}`),
    ),
  );
});

// ---------------------------------------------------------------------------
// Logic
// ---------------------------------------------------------------------------

const navigate = (props: WorkspacePageProps, sub?: HarnessSubPage, detail?: HarnessDetail | null) =>
  WorkspacePageEvents.RequestedNavigate({ route: harnessRoute(props.route, sub, detail) });

export const HarnessPage = HarnessPageDef.make({
  init: ($) => {
    const detail = workspaceRoute($.props.route).harnessDetail;
    const sync = $.props.view.harnessState?.sync ?? null;
    return {
      agentsOpen: detail?.kind === "attempt",
      selectedAgentId: detail?.kind === "attempt" ? detail.id : "",
      lastSync: { workflowId: sync?.workflow_id ?? "", stage: syncStageForStatus(sync?.status) ?? "requested" },
      epochLoadAttemptedFor: "",
    };
  },
  update: {
    ClickedAgentsToggle: ($) => $.evolve({ agentsOpen: (open) => !open }),
    ClickedHarnessView: ($, { sub }) => $.emit(navigate($.props, sub)),
    ClickedEpochNavigation: ($, { detail }) => $.emit(navigate($.props, "run", detail)),
    ClickedSyncStage: ($, { stage }) => $.emit(navigate($.props, "sync", { kind: "stage", id: stage })),
    ClickedBackToSync: ($) => $.emit(navigate($.props, "sync")),
    ClickedLoadRunDetails: ($) => $.emit(WorkspacePageEvents.RequestedRunDetails()),
    ClickedDashboardAction: ($, { action }) => $.emit(WorkspacePageEvents.RequestedAction({ action })),
    ClickedReviewState: ($, { branch, subState }) => $.emit(WorkspacePageEvents.RequestedReviewState({ branch, subState })),
    ChangedHarnessRoute: ($, { attemptId }) =>
      attemptId === null ? $.evolve({ agentsOpen: false }) : $.evolve({ selectedAgentId: attemptId, agentsOpen: true }),
    ObservedSyncStage: ($, { stage, workflowId }) => $.evolve({ lastSync: { workflowId, stage } }),
    NeededEpochRunDetails: ($, { epochId }) =>
      $.model.epochLoadAttemptedFor === epochId
        ? $.model
        : $.evolve({ epochLoadAttemptedFor: epochId }).emit(WorkspacePageEvents.RequestedRunDetails()),
    RequestedWorkModeTables: ($, { mode }) => $.emit(WorkspacePageEvents.RequestedWorkMode({ mode })),
    SelectedAgentTables: ($, { workerStateId }) => $.evolve({ selectedAgentId: workerStateId, agentsOpen: true }),
    RequestedRunDetailsAgents: ($) => $.emit(WorkspacePageEvents.RequestedRunDetails()),
    RequestedEpochAgents: ($, { epochId }) => $.emit(navigate($.props, "run", { kind: "epoch", id: epochId })),
    SelectedWorkerStateAgents: ($, { workerStateId }) => $.evolve({ selectedAgentId: workerStateId }),
  },
  subscriptions: ($) => {
    const props = $.props;
    const route = workspaceRoute(props.route);
    const detail = route.harnessDetail;
    const sync = props.view.harnessState?.sync ?? null;
    const syncStage = syncStageForStatus(sync?.status);
    const epochId = routeEpoch(props);
    return [
      // A new route detail opens the browser on an attempt, or closes it.
      Subscription.make("route", [detail?.kind ?? "", detail?.id ?? "", route.harnessSub ?? ""], ([kind, id]) =>
        Stream.make(HarnessPageMessage.ChangedHarnessRoute({ attemptId: kind === "attempt" ? id : null }))),
      sync !== null && syncStage !== null &&
      Subscription.make("sync-stage", [sync.workflow_id, syncStage], ([workflowId, stage]) =>
        Stream.make(HarnessPageMessage.ObservedSyncStage({ workflowId, stage }))),
      epochId !== null && $.model.epochLoadAttemptedFor !== epochId &&
      epochNeedsRunDetails(props.dashboard, props.runDetails, epochId, props.loadingRunDetails) &&
      Subscription.make("epoch-run-details", epochId, (id) => Stream.make(HarnessPageMessage.NeededEpochRunDetails({ epochId: id }))),
    ];
  },
  view: harnessPageView,
});
