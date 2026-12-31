/**
 * The details rail beside every workspace page: what is running now, the
 * Sync, Run and PR workflow tabs with their Config and Actions subtabs, and
 * the last operation's activity. The App owns the frame (collapsed, width)
 * and the route; the rail owns which subtab each workflow shows and whether
 * the Activity section is open (saved in localStorage).
 *
 * The rail opens and points itself at a request: a `tabRequest` prop (a new
 * nonce is a new request) or `?details=run|logs|process` in the page URL at
 * load. Run opens Run > Config; logs and process open and scroll to Activity.
 */
import { JournalDetails } from "./_components/JournalDetails";
import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { ChevronDown, ChevronLeft, ChevronRight } from "@/icons";
import { DashboardActionSchema, FormPatchValue } from "@/domain/values";
import { asObject, text } from "@/lib/format";
import { DetailsRailEvents, DetailsRailProps, type DetailsRailProps as DetailsRailPropsType } from "@/pages/workspace/_lib/page";
import type { DashboardAction } from "@/pages/workspace/_lib/types";
import { WorkflowTab, workflowTabForSubPage, type AppRoute } from "@/routing";
import { defaultWorkflowSubTab, type SubTab, type SubTabbedWorkflow } from "./_lib/workflow-subtabs";
import { NowPanel, nowPanelRunning } from "./_components/now-panel";
import { OperationActivity } from "./_components/operation-activity";
import { PrSection } from "./_components/pr-section";
import { RunActionsSection } from "./_components/run-actions-section";
import { RunSetup } from "./_components/RunSetup";
import { SyncSection } from "./_components/sync-section";
import { subTabRefs, SubtabStrip, WorkflowTabs, workflowTabRefs } from "./_components/tabs";

const SubTabSchema = Schema.Literals(["config", "actions"]);
const SubTabbedWorkflowSchema = Schema.Literals(["sync", "run"]);
const RequestedSection = Schema.Literals(["config", "activity"]);
type RequestedSection = typeof RequestedSection.Type;

const ACTIVITY_STORAGE_KEY = "detailsRail.section.activity";

const DetailsRailModel = Schema.Struct({
  runSubTab: SubTabSchema,
  syncSubTab: SubTabSchema,
  /** The workflow tab the subtabs were last chosen for: a move to another resets that one's subtab. */
  workflowTab: Schema.NullOr(WorkflowTab),
  activityOpen: Schema.Boolean,
  /** Counts the seconds while the managed process runs, so the elapsed time re-renders. */
  ticks: Schema.Number,
});

export const DetailsRailMessage = UiSchema.TaggedEnum({
  CompletedReadRailStart: { requested: Schema.NullOr(RequestedSection), activityOpen: Schema.NullOr(Schema.Boolean) },
  ReceivedTabRequest: { tab: Schema.Literals(["logs", "process", "run"]) },
  ChangedWorkflowTab: { tab: Schema.NullOr(WorkflowTab) },
  Ticked: {},
  ClickedShow: {},
  ClickedHide: {},
  PressedResizeHandle: {},
  DraggedResizeHandle: { width: Schema.Number },
  ReleasedResizeHandle: {},
  ClickedWorkflowTab: { tab: WorkflowTab },
  PressedWorkflowTabKey: { tab: WorkflowTab },
  ClickedSubTab: { workflow: SubTabbedWorkflowSchema, subTab: SubTabSchema },
  PressedSubTabKey: { workflow: SubTabbedWorkflowSchema, subTab: SubTabSchema },
  ClickedActivity: {},
  ClickedAction: { action: DashboardActionSchema },
  RequestedFormRunSetup: { patch: FormPatchValue },
  RequestedFormSync: { patch: FormPatchValue },
});
export type DetailsRailMessage = typeof DetailsRailMessage.Type;

/** Reads what the page asked for at load: `?details=` in the URL, and the saved Activity disclosure. */
export const ReadRailStart = Command.make("ReadRailStart", {}, () =>
  Effect.sync(() => {
    let requested: RequestedSection | null = null;
    let activityOpen: boolean | null = null;
    try {
      const details = new URLSearchParams(window.location.search).get("details");
      requested = details === "run" ? "config" : details === "logs" || details === "process" ? "activity" : null;
    } catch {
      requested = null;
    }
    try {
      const stored = localStorage.getItem(ACTIVITY_STORAGE_KEY);
      activityOpen = stored === null ? null : stored !== "1";
    } catch {
      activityOpen = null;
    }
    return DetailsRailMessage.CompletedReadRailStart({ requested, activityOpen });
  }));

/** Saves the Activity disclosure. The disclosure still works if storage is unavailable. */
export const WriteActivityOpen = Command.make("WriteActivityOpen", { args: { open: Schema.Boolean } }, ({ open }) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(ACTIVITY_STORAGE_KEY, open ? "0" : "1");
    } catch {
      // Storage is optional.
    }
    return Component.noop;
  }));

/** One step of a drag of the rail's left edge. */
export type RailResizeStep =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Moved"; readonly width: number }
  | { readonly _tag: "Ended" };

/**
 * The steps of the drags of the resize handle: a press starts one, each
 * pointer move anywhere in the window asks for the width from the pointer to
 * the window's right edge, and the release ends it.
 */
export const railResizeSteps = (handle: HTMLElement): Stream.Stream<RailResizeStep> =>
  Stream.callback<RailResizeStep>((queue) =>
    Effect.gen(function*() {
      const view = handle.ownerDocument.defaultView;
      let stop: (() => void) | null = null;
      const down = (event: PointerEvent) => {
        event.preventDefault();
        stop?.();
        Queue.offerUnsafe(queue, { _tag: "Started" });
        const move = (moved: PointerEvent) => Queue.offerUnsafe(queue, { _tag: "Moved", width: (view?.innerWidth ?? 0) - moved.clientX });
        const up = () => {
          stop?.();
          Queue.offerUnsafe(queue, { _tag: "Ended" });
        };
        stop = () => {
          stop = null;
          view?.removeEventListener("pointermove", move);
          view?.removeEventListener("pointerup", up);
        };
        view?.addEventListener("pointermove", move);
        view?.addEventListener("pointerup", up);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => handle.addEventListener("pointerdown", down)),
        () =>
          Effect.sync(() => {
            handle.removeEventListener("pointerdown", down);
            stop?.();
          }),
      );
    }));

export const TrackRailResize = Mount.makeStream("TrackRailResize", {}, (handle: HTMLElement) => railResizeSteps(handle));

const toResizeMessage = (step: RailResizeStep): DetailsRailMessage =>
  step._tag === "Started"
    ? DetailsRailMessage.PressedResizeHandle()
    : step._tag === "Moved"
    ? DetailsRailMessage.DraggedResizeHandle({ width: step.width })
    : DetailsRailMessage.ReleasedResizeHandle();

const ActivitySection = Html.ref("ActivitySection", "section");

const silent = () => Component.noop;

/** The workflow tab the route shows, or the view's recommendation. */
const workflowTabOf = (props: DetailsRailPropsType): WorkflowTab | null => {
  const routeSub = props.route.kind === "workspace" ? props.route.harnessSub : undefined;
  return workflowTabForSubPage(routeSub ?? props.view.recommendedSub);
};

const harnessRoute = (props: DetailsRailPropsType, tab: WorkflowTab): AppRoute => {
  const gameId = props.route.kind === "workspace" ? props.route.gameId : undefined;
  return { kind: "workspace", section: "harness", ...(gameId === undefined ? {} : { gameId }), harnessSub: tab };
};

const DetailsRailDef = Html.component({
  name: "DetailsRail",
  props: DetailsRailProps,
  model: DetailsRailModel,
  message: DetailsRailMessage,
  events: DetailsRailEvents,
});

export const DetailsRail = DetailsRailDef.make({
  init: ($) =>
    $.set({
      runSubTab: defaultWorkflowSubTab("run", $.props.view.harnessState),
      syncSubTab: defaultWorkflowSubTab("sync", $.props.view.harnessState),
      workflowTab: workflowTabOf($.props),
      activityOpen: false,
      ticks: 0,
    }).run(ReadRailStart.make({})),
  update: {
    CompletedReadRailStart: ($, { activityOpen, requested }) => {
      const opened = $.evolve({
        activityOpen: requested === "activity" || (activityOpen ?? false),
        ...(requested === "config" ? { runSubTab: "config" as const } : {}),
      });
      if (requested === null) return opened;
      const shown = opened.emit(DetailsRailEvents.RequestedCollapsed({ collapsed: false }));
      if (requested === "activity") {
        return shown.run(WriteActivityOpen.make({ open: true })).run(HtmlCommand.scrollIntoView(ActivitySection, silent, { block: "nearest" }));
      }
      return workflowTabOf($.props) === "run" ? shown : shown.emit(DetailsRailEvents.RequestedNavigate({ route: harnessRoute($.props, "run") }));
    },
    ReceivedTabRequest: ($, { tab }) => {
      if (tab === "run") {
        const opened = $.evolve({ runSubTab: "config" }).emit(DetailsRailEvents.RequestedCollapsed({ collapsed: false }));
        return workflowTabOf($.props) === "run" ? opened : opened.emit(DetailsRailEvents.RequestedNavigate({ route: harnessRoute($.props, "run") }));
      }
      return $.evolve({ activityOpen: true })
        .emit(DetailsRailEvents.RequestedCollapsed({ collapsed: false }))
        .run(WriteActivityOpen.make({ open: true }))
        .run(HtmlCommand.scrollIntoView(ActivitySection, silent, { block: "nearest" }));
    },
    ChangedWorkflowTab: ($, { tab }) => {
      if (tab === $.model.workflowTab) return $.model;
      if (tab === "run") return $.evolve({ workflowTab: tab, runSubTab: defaultWorkflowSubTab("run", $.props.view.harnessState) });
      if (tab === "sync") return $.evolve({ workflowTab: tab, syncSubTab: defaultWorkflowSubTab("sync", $.props.view.harnessState) });
      return $.evolve({ workflowTab: tab });
    },
    Ticked: ($) => $.evolve({ ticks: (n) => n + 1 }),
    ClickedShow: ($) => $.emit(DetailsRailEvents.RequestedCollapsed({ collapsed: false })),
    ClickedHide: ($) => $.emit(DetailsRailEvents.RequestedCollapsed({ collapsed: true })),
    PressedResizeHandle: ($) => $.emit(DetailsRailEvents.StartedResize()),
    DraggedResizeHandle: ($, { width }) => $.emit(DetailsRailEvents.RequestedWidth({ width })),
    ReleasedResizeHandle: ($) => $.emit(DetailsRailEvents.EndedResize()),
    ClickedWorkflowTab: ($, { tab }) => $.emit(DetailsRailEvents.RequestedNavigate({ route: harnessRoute($.props, tab) })),
    PressedWorkflowTabKey: ($, { tab }) =>
      $.emit(DetailsRailEvents.RequestedNavigate({ route: harnessRoute($.props, tab) })).run(HtmlCommand.focus(workflowTabRefs[tab], silent)),
    ClickedSubTab: ($, { subTab, workflow }) => $.evolve(workflow === "run" ? { runSubTab: subTab } : { syncSubTab: subTab }),
    PressedSubTabKey: ($, { subTab, workflow }) =>
      $.evolve(workflow === "run" ? { runSubTab: subTab } : { syncSubTab: subTab }).run(HtmlCommand.focus(subTabRefs[workflow][subTab], silent)),
    ClickedActivity: ($) => $.evolve({ activityOpen: !$.model.activityOpen }).run(WriteActivityOpen.make({ open: !$.model.activityOpen })),
    ClickedAction: ($, { action }) => $.emit(DetailsRailEvents.RequestedAction({ action })),
    RequestedFormRunSetup: ($, { patch }) => $.emit(DetailsRailEvents.RequestedForm({ patch })),
    RequestedFormSync: ($, { patch }) => $.emit(DetailsRailEvents.RequestedForm({ patch })),
  },
  subscriptions: ($) => {
    const request = $.props.tabRequest;
    return [
      request !== null &&
      Subscription.make("tabRequest", [request.nonce, request.tab], ([, tab]) => Stream.make(DetailsRailMessage.ReceivedTabRequest({ tab }))),
      Subscription.make("workflowTab", workflowTabOf($.props), (tab) => Stream.make(DetailsRailMessage.ChangedWorkflowTab({ tab }))),
      nowPanelRunning($.props.dashboard) &&
      Subscription.make("tick", "1 second", (interval) =>
        Stream.tick(interval).pipe(Stream.drop(1), Stream.map(() => DetailsRailMessage.Ticked()))),
    ];
  },
  view: (h, model) => {
    const props = h.props;
    const { busy, collapsed, dashboard, form, view } = props;
    const workflowTab = workflowTabOf(props);
    const activityHint = text(asObject(asObject(dashboard?.process).operation).status);
    const onAction = (action: DashboardAction) => DetailsRailMessage.ClickedAction({ action });
    const iconButton = "inline-flex h-8 w-8 shrink-0 items-center justify-center border border-line2 bg-raised text-soft hover:border-faint hover:text-fg";

    return h.aside
      .class(`details-rail ${collapsed ? "details-rail-collapsed" : "details-rail-open"} relative grid min-w-0 border-l border-line2 bg-panel ${
        collapsed ? "grid-rows-[minmax(0,1fr)]" : "grid-rows-[auto_minmax(0,1fr)]"
      } overflow-hidden max-[1180px]:col-span-2 max-[1180px]:border-t max-[780px]:block`)
      .children(
        !collapsed
          ? h.div
            .key("resize")
            .attr("aria-hidden", "true")
            .class("details-rail-resize-handle")
            .attr("title", "Drag to resize")
            .onMount(TrackRailResize().pipe(Mount.map(toResizeMessage)))
          : null,
        collapsed
          ? h.div.key("tab-collapsed").class(
            "details-rail-tab z-10 flex h-full flex-col items-center justify-start gap-3 bg-raised px-0 max-[1180px]:h-[42px] max-[1180px]:flex-row max-[1180px]:items-center max-[1180px]:gap-2 max-[1180px]:px-3",
          ).children(
            h.div.class("flex h-[68px] w-full shrink-0 items-center justify-center border-b border-line2 max-[1180px]:h-auto max-[1180px]:w-auto max-[1180px]:border-b-0").children(
              h.button.attr("aria-expanded", "false").class(iconButton).on("click", DetailsRailMessage.ClickedShow()).attr("title", "Show details").attr("type", "button").children(
                ChevronLeft(h, { size: 16 }),
                h.span.class("sr-only").children("Show"),
              ),
            ),
            h.span
              .class("[writing-mode:vertical-rl] rotate-180 text-[11px] font-bold uppercase tracking-[0.14em] text-soft max-[1180px]:[writing-mode:initial] max-[1180px]:rotate-0")
              .children("Details"),
          )
          : h.div.key("tab-open").class("details-rail-tab sticky top-0 z-10 flex h-[68px] items-center gap-2 border-b border-line2 bg-raised px-3 max-[1180px]:static max-[1180px]:h-[42px]").children(
            h.h2.class("m-0 min-w-0 flex-1 overflow-hidden px-3 text-center text-ellipsis whitespace-nowrap text-[13px] font-bold uppercase tracking-[0.14em] text-soft").children("Details"),
            h.button.attr("aria-expanded", "true").class(iconButton).on("click", DetailsRailMessage.ClickedHide()).attr("title", "Hide details").attr("type", "button").children(
              ChevronRight(h, { size: 16 }),
              h.span.class("sr-only").children("Hide"),
            ),
          ),
        props.journal ? h.div.key("content").class(`details-rail-content ${collapsed ? "hidden" : ""} min-h-0 overflow-auto`).children(
          JournalDetails(h, props.journal),
        ) : h.div.key("content").class(`details-rail-content ${collapsed ? "hidden" : ""} min-h-0 overflow-auto`).children(
          NowPanel(h, { busy, dashboard, onAction, view }),
          WorkflowTabs(h, {
            activeTab: workflowTab,
            onKey: (tab) => DetailsRailMessage.PressedWorkflowTabKey({ tab }),
            onSelect: (tab) => DetailsRailMessage.ClickedWorkflowTab({ tab }),
          }),
          workflowTab === "run" || workflowTab === "sync"
            ? h.div.key(`panel-${workflowTab}`).attr("aria-labelledby", `details-workflow-tab-${workflowTab}`).id(`details-workflow-panel-${workflowTab}`).attr("role", "tabpanel").children(
              SubtabStrip(h, {
                activeSubTab: workflowTab === "run" ? model.runSubTab : model.syncSubTab,
                onKey: (subTab) => DetailsRailMessage.PressedSubTabKey({ workflow: workflowTab, subTab }),
                onSelect: (subTab) => DetailsRailMessage.ClickedSubTab({ workflow: workflowTab, subTab }),
                workflow: workflowTab,
              }),
              SubPanel(h, workflowTab, workflowTab === "run" ? model.runSubTab : model.syncSubTab).children(
                workflowTab === "run"
                  ? model.runSubTab === "config"
                    ? RunSetup(h, {
                      props: { form, view },
                      onEmit: { RequestedForm: ({ patch }) => DetailsRailMessage.RequestedFormRunSetup({ patch }) },
                    })
                    : RunActionsSection(h, { busy, onAction, view })
                  : SyncSection(h, {
                    busy,
                    form,
                    mode: model.syncSubTab,
                    onAction,
                    onForm: (patch) => DetailsRailMessage.RequestedFormSync({ patch }),
                    view,
                  }),
              ),
            )
            : null,
          workflowTab === "pr"
            ? h.div.key("panel-pr").attr("aria-labelledby", "details-workflow-tab-pr").id("details-workflow-panel-pr").attr("role", "tabpanel").children(PrSection(h, { view }))
            : null,
          h.section.key("activity").class("border-b border-line").ref(ActivitySection).children(
            h.button
              .attr("aria-controls", "details-rail-section-activity")
              .attr("aria-expanded", model.activityOpen ? "true" : "false")
              .class("flex min-h-10 w-full items-center justify-between gap-3 bg-panel px-3 py-2 text-left hover:bg-raised")
              .on("click", DetailsRailMessage.ClickedActivity())
              .attr("type", "button")
              .children(
                h.span.class("flex min-w-0 items-center gap-2").children(
                  h.span.class("shrink-0 text-dim").children(model.activityOpen ? ChevronDown(h, { size: 13 }) : ChevronRight(h, { size: 13 })),
                  h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[10px] font-bold uppercase tracking-[0.12em] text-soft").children("Activity"),
                ),
                activityHint
                  ? h.span.class("min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right text-[10px] font-bold uppercase tracking-[0.08em] text-dim").attr("title", activityHint).children(activityHint)
                  : null,
              ),
            model.activityOpen
              ? h.div.class("border-t border-line").id("details-rail-section-activity").children(
                h.div.class("p-3").children(OperationActivity(h, { props: { dashboard } })),
              )
              : null,
          ),
        ),
      );
  },
});

/** The panel of the selected subtab. */
const SubPanel = <M>(h: Html.H<M>, workflow: SubTabbedWorkflow, subTab: SubTab) =>
  h.div.attr("aria-labelledby", `details-${workflow}-subtab-${subTab}`).id(`details-${workflow}-subpanel-${subTab}`).attr("role", "tabpanel");

