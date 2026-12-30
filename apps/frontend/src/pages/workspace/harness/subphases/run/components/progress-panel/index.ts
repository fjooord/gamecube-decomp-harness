import type { Entry } from "../../../../../../../../../engine/measure/history";
import { engineSeries, testSeries, type TestScore } from "./_lib/engine-series";
import type { Html } from "@effect/ui/html";
import type { Dashboard } from "@/lib/format";
import { TimelineChart } from "./_components/TimelineChart";

/** The run's score history panel. */
export const ProgressPanel = <M>(h: Html.H<M>, { dashboard }: { readonly dashboard: Dashboard | null }) =>
  h.div.class("overflow-hidden rounded-none border border-line bg-panel").children(TimelineChart(h, { props: { dashboard } }));

export const EngineProgressPanel = <M>(
  h: Html.H<M>,
  { builds, since, byCode }: { builds: readonly Entry[]; since: number; byCode: boolean },
) => TimelineChart(h, { props: { dashboard: null, engine: engineSeries(builds, since, byCode) } });


export const TestProgressPanel = <M>(h: Html.H<M>, scores: TestScore[]) =>
  TimelineChart(h, { props: { dashboard: null, engine: testSeries(scores) } });
