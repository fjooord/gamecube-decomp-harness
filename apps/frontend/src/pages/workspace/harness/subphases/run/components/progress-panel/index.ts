import type { Html } from "@effect/ui/html";
import type { Dashboard } from "@/lib/format";
import { TimelineChart } from "./_components/TimelineChart";

/** The run's score history panel. */
export const ProgressPanel = <M>(h: Html.H<M>, { dashboard }: { readonly dashboard: Dashboard | null }) =>
  h.div.class("overflow-hidden rounded-none border border-line bg-panel").children(TimelineChart(h, { props: { dashboard } }));
