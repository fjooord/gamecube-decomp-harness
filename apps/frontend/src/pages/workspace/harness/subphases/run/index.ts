import type { Html } from "@effect/ui/html";
import type { FormState } from "@/lib/api-types";
import type { Dashboard } from "@/lib/format";
import type { HarnessView } from "@/pages/workspace/_lib/types";
import { BoundaryPanel, boundaryPanelVisible } from "./components/boundary-panel";
import { ProgressPanel } from "./components/progress-panel";
import { type WorkMode, WorkTables } from "./components/work-tables";

/** The Run view: the score history, the epoch boundary and the work tables. */
export const RunModePage = <M>(h: Html.H<M>, props: {
  readonly dashboard: Dashboard | null;
  readonly form: FormState;
  readonly runId: string;
  readonly view: HarnessView;
  readonly workMode: WorkMode;
  /** React: setWorkMode(mode). */
  readonly onWorkMode: (mode: WorkMode) => M;
  /** React: onSelectAgent(workerStateId). */
  readonly onSelectAgent: (workerStateId: string) => M;
}) =>
  h.div.class("grid gap-4").children(
    ProgressPanel(h, { dashboard: props.dashboard }).key("progress"),
    boundaryPanelVisible(props.dashboard, props.view)
      ? BoundaryPanel(h, { props: { dashboard: props.dashboard, form: props.form, runId: props.runId, view: props.view } })
      : null,
    WorkTables(h, {
      props: { dashboard: props.dashboard, workMode: props.workMode },
      onEmit: {
        RequestedWorkMode: ({ mode }) => props.onWorkMode(mode),
        SelectedAgent: ({ workerStateId }) => props.onSelectAgent(workerStateId),
      },
    }),
  );
