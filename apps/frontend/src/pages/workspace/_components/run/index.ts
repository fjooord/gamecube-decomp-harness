/**
 * The run controls of the server projection (start, resume, stop, cancel,
 * recover, plus Pause) as a view function. `onAction` returns the caller's
 * message for a dashboard action (React: onAction(action)).
 */
import type { Html } from "@effect/ui/html";
import { Button } from "@/components/primitives";
import { AlertTriangle, Ban, Play, RotateCcw, X } from "@/icons";
import { harnessStateAction, prettyStatus } from "@/pages/workspace/_lib/model";
import type { DashboardAction, DispatchStateActionProjection, HarnessStateViewModel } from "@/pages/workspace/_lib/types";

const RUN_ACTIONS: ReadonlyArray<{
  actionId: string;
  dashboardAction: DashboardAction;
  icon: typeof Play;
  label: string;
}> = [
  { actionId: "run.start", dashboardAction: "runStart", icon: Play, label: "Start" },
  { actionId: "run.resume", dashboardAction: "runResume", icon: Play, label: "Resume" },
  { actionId: "run.hard_stop", dashboardAction: "runHardStop", icon: X, label: "Stop" },
  { actionId: "run.cancel", dashboardAction: "runCancel", icon: Ban, label: "Cancel" },
  { actionId: "run.recover", dashboardAction: "runRecover", icon: RotateCcw, label: "Recover" },
];

function projectionTitle(projection: DispatchStateActionProjection | null): string {
  if (!projection) return "Action is missing from the server projection.";
  if (!projection.enabled) {
    return projection.blocked_by.map((blocker) => blocker.message || prettyStatus(blocker.code)).join("; ") || "Blocked by the server projection.";
  }
  return projection.expected_transition;
}

export const RunActionsGrid = <M>(h: Html.H<M>, { busy, harnessState, onAction }: {
  readonly busy: boolean;
  readonly harnessState: HarnessStateViewModel | null;
  readonly onAction: (action: DashboardAction) => M;
}) =>
  h.div.class("grid grid-cols-1 gap-2").children(
    harnessState?.state
      ? Button(h, {
        disabled: busy || harnessState.state.execution.desired === "paused",
        onClick: onAction("harnessPause"),
        title: "Stop admitting work and let active claims and integration settle.",
        type: "button",
        children: "Pause",
      }).key("pause")
      : null,
    RUN_ACTIONS.map((definition) => {
      const projection = harnessStateAction(harnessState, definition.actionId);
      return h.div.key(definition.actionId).class("min-w-0 border border-line bg-card p-2").children(
        Button(h, {
          className: "w-full",
          disabled: busy || !projection?.enabled,
          icon: definition.icon(h, { size: 13 }),
          onClick: onAction(definition.dashboardAction),
          title: projectionTitle(projection),
          tone: projection?.confirmation_required
            ? "danger"
            : definition.actionId === "run.start" || definition.actionId === "run.resume"
            ? "primary"
            : undefined,
          type: "button",
          children: definition.label,
        }).key("button"),
        h.div.key("info").class("mt-1.5 text-[10px] leading-4 text-dim").children(
          projection?.confirmation_required
            ? h.span.key("confirm").class("inline-flex items-center gap-1 font-bold uppercase tracking-[0.08em] text-down").children(
              AlertTriangle(h, { size: 11 }),
              " Confirm required",
            )
            : h.span.key("no-confirm").class("font-bold uppercase tracking-[0.08em]").children("No confirmation"),
          h.div.key("transition").class("mt-0.5 text-soft").children(projection?.expected_transition || "Unavailable"),
          !projection?.enabled && projection?.blocked_by.length
            ? h.div.key("blocked").class("mt-0.5 text-warn").children(
              projection.blocked_by.map((blocker) => blocker.message || prettyStatus(blocker.code)).join("; "),
            )
            : null,
        ),
      );
    }),
  );
