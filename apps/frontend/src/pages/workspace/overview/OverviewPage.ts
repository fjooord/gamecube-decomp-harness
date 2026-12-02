/**
 * The Overview page: the harness summary, the links into the harness, and
 * the game's sync card. A component with the workspace page contract (props
 * WorkspacePageProps, events WorkspacePageEvents) and no state of its own.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Button, PageHeader } from "@/components/primitives";
import { DashboardActionSchema } from "@/domain/values";
import { ListTree, RefreshCw } from "@/icons";
import { WorkspacePageEvents, WorkspacePageProps } from "@/pages/workspace/_lib/page";
import { harnessRoute } from "@/pages/workspace/harness/route";
import { HarnessSummary } from "@/pages/workspace/harness/summary";
import { SyncStateCard } from "./SyncStateCard";

const OverviewPageMessage = UiSchema.TaggedEnum({
  ClickedOpenHarness: {},
  ClickedBoundaryHistory: {},
  ClickedDashboardAction: { action: DashboardActionSchema },
});
type OverviewPageMessage = typeof OverviewPageMessage.Type;

export const OverviewPage = Html.component({
  name: "OverviewPage",
  props: WorkspacePageProps,
  model: Schema.Null,
  message: OverviewPageMessage,
  events: WorkspacePageEvents,
}).make({
  init: () => null,
  update: {
    ClickedOpenHarness: ($) =>
      $.emit(WorkspacePageEvents.RequestedNavigate({ route: harnessRoute($.props.route, $.props.view.recommendedSub) })),
    ClickedBoundaryHistory: ($) => $.emit(WorkspacePageEvents.RequestedNavigate({ route: harnessRoute($.props.route, "artifacts") })),
    ClickedDashboardAction: ($, { action }) => $.emit(WorkspacePageEvents.RequestedAction({ action })),
  },
  view: (h) => {
    const { busy, view } = h.props;
    return h.div.class("contents").children(
      PageHeader(h, { kicker: view.game?.displayName ?? "No game selected", title: "Overview" }).key("header"),
      h.div.key("body").class("@container grid min-h-0 flex-1 content-start gap-4 overflow-auto p-4 max-w-4xl").children(
        HarnessSummary(h, { view }).key("summary"),
        h.div.key("links").class("flex flex-wrap gap-2").children(
          Button(h, { icon: ListTree(h, { size: 13 }), onClick: OverviewPageMessage.ClickedOpenHarness(), tone: "primary", type: "button", children: "Open Harness" }).key("harness"),
          Button(h, { onClick: OverviewPageMessage.ClickedBoundaryHistory(), type: "button", children: "Boundary History" }).key("history"),
          Button(h, { disabled: busy, icon: RefreshCw(h, { size: 13 }), onClick: OverviewPageMessage.ClickedDashboardAction({ action: "refresh" }), type: "button", children: "Refresh" }).key("refresh"),
        ),
        SyncStateCard(h, {
          busy,
          harnessState: view.harnessState,
          onAction: (action) => OverviewPageMessage.ClickedDashboardAction({ action }),
        }).key("sync"),
      ),
    );
  },
});
