/**
 * The contract between the App root and each workspace page and the details
 * rail. The App owns the shared state (the route, the run form, the
 * dashboard stream, the style settings, the run details) and passes it down
 * as WorkspacePageProps. A page asks the App for a change with one of
 * WorkspacePageEvents, mapped by the App in onEmit, where the React pages
 * called the App's callbacks:
 *
 * | React callback            | Event                                   |
 * |---------------------------|-----------------------------------------|
 * | onNavigate(route), nav.*  | RequestedNavigate({ route })            |
 * | onAction(action)          | RequestedAction({ action })             |
 * | onOpenPr(branch)          | RequestedAction({ action: "openPr", payload: { prBranch } }) |
 * | onPrepareLocalPr(branch)  | RequestedAction({ action: "prepareLocalPr", payload: { prBranch } }) |
 * | setForm(patch)            | RequestedForm({ patch })                |
 * | onGrainSettingsChange(p)  | RequestedGrainSettings({ patch })       |
 * | setImprovedMode(mode)     | RequestedImprovedMode({ mode })         |
 * | setImprovedPage(page)     | RequestedImprovedPage({ page })         |
 * | setWorkMode(mode)         | RequestedWorkMode({ mode })             |
 * | loadRunDetails()          | RequestedRunDetails()                   |
 * | onSetReviewState(b, s)    | RequestedReviewState({ branch, subState }) |
 *
 * A page that needs none of a field ignores it. Every page is a component
 * with these props and events, so the App can load it lazily.
 */
import { UiSchema } from "@effect/ui";
import { Schema } from "effect";
import { JournalState } from "@/components/app/journal";
import { FormState } from "@/lib/api-types";
import { GrainSettings } from "@/lib/styleSettings";
import { AppRoute } from "@/routing";
import {
  DashboardActionSchema,
  DashboardValue,
  FormPatchValue,
  GrainSettingsPatchValue,
  HarnessViewValue,
  ImprovedModeSchema,
  JsonObjectValue,
  RunDetailsValue,
  UiConfigValue,
  WorkModeSchema,
} from "@/domain/values";

export const WorkspacePageProps = Schema.Struct({
  /** The current route; its kind is always "workspace" here. */
  route: AppRoute,
  journal: Schema.optionalKey(JournalState),
  form: FormState,
  config: Schema.NullOr(UiConfigValue),
  dashboard: Schema.NullOr(DashboardValue),
  view: HarnessViewValue,
  /** An operator action is in flight. */
  busy: Schema.Boolean,
  grainSettings: GrainSettings,
  improvedMode: ImprovedModeSchema,
  improvedPage: Schema.Number,
  workMode: WorkModeSchema,
  runDetails: Schema.NullOr(RunDetailsValue),
  loadingRunDetails: Schema.Boolean,
});
export type WorkspacePageProps = typeof WorkspacePageProps.Type;

const pageEventFields = {
  RequestedRange: { range: Schema.String },
  RequestedNavigate: { route: AppRoute },
  RequestedAction: { action: DashboardActionSchema, payload: Schema.optionalKey(JsonObjectValue) },
  RequestedForm: { patch: FormPatchValue },
  RequestedGrainSettings: { patch: GrainSettingsPatchValue },
  RequestedImprovedMode: { mode: ImprovedModeSchema },
  RequestedImprovedPage: { page: Schema.Number },
  RequestedWorkMode: { mode: WorkModeSchema },
  RequestedRunDetails: {},
  RequestedReviewState: { branch: Schema.String, subState: Schema.String },
};

export const WorkspacePageEvents = UiSchema.TaggedEnum(pageEventFields);
export type WorkspacePageEvents = typeof WorkspacePageEvents.Type;

/** The workspace route of the props (the App renders pages only on one). */
export type WorkspaceRoute = Extract<AppRoute, { kind: "workspace" }>;
export const workspaceRoute = (route: AppRoute): WorkspaceRoute =>
  route.kind === "workspace" ? route : { kind: "workspace", section: "overview" };

/** The details rail's props: the page props plus the rail's frame, which the App owns (it persists them). */
export const DetailsRailProps = Schema.Struct({
  ...WorkspacePageProps.fields,
  collapsed: Schema.Boolean,
  /** A request to open the rail on a tab, such as the logs when an operation starts. A new nonce is a new request. */
  tabRequest: Schema.NullOr(Schema.Struct({ nonce: Schema.Number, tab: Schema.Literals(["logs", "process", "run"]) })),
});
export type DetailsRailProps = typeof DetailsRailProps.Type;

/** The page events plus the rail's frame changes (React: onCollapsedChange, onResizeStart, onWidthChange, onResizeEnd). */
export const DetailsRailEvents = UiSchema.TaggedEnum({
  ...pageEventFields,
  RequestedCollapsed: { collapsed: Schema.Boolean },
  StartedResize: {},
  RequestedWidth: { width: Schema.Number },
  EndedResize: {},
});
export type DetailsRailEvents = typeof DetailsRailEvents.Type;
