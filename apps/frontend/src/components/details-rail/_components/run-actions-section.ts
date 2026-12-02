/** The rail's Run > Actions subtab: Start Run, then the projected run controls. */
import type { Html } from "@effect/ui/html";
import { Button } from "@/components/primitives";
import { Play } from "@/icons";
import { RunActionsGrid } from "@/pages/workspace/_components/run";
import type { DashboardAction, HarnessView } from "@/pages/workspace/_lib/types";

export const RunActionsSection = <M>(h: Html.H<M>, { busy, onAction, view }: {
  readonly busy: boolean;
  readonly onAction: (action: DashboardAction) => M;
  readonly view: HarnessView;
}) => {
  const startBlocked = view.prepareState.readyToStartRun
    ? ""
    : view.operationActive
    ? `${view.operationLabel} is in progress.`
    : view.process.running
    ? "Workers are already running."
    : "Preparation is not ready.";
  return h.div.class("grid gap-3 p-3").children(
    Button(h, {
      children: "Start Run",
      disabled: busy || !view.prepareState.readyToStartRun,
      icon: Play(h, { size: 14 }),
      onClick: onAction("startWork"),
      title: startBlocked || "Initialize the run and start workers.",
      tone: view.prepareState.readyToStartRun ? "primary" : undefined,
      type: "button",
    }),
    RunActionsGrid(h, { busy, harnessState: view.harnessState, onAction }),
  );
};
