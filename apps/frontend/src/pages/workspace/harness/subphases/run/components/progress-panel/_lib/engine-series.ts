import { Schema } from "effect";
import type { Entry } from "../../../../../../../../../../engine/measure/history";
import type { ChartMark } from "./types";
import { layoutChart } from "./chart-model";

// Pass only plotted values to the hover component, never reports or symbol lists.
export const EngineSeries = Schema.Struct({
  byCode: Schema.Boolean,
  points: Schema.Array(Schema.Struct({
    seq: Schema.Number, at: Schema.Number, plottedAt: Schema.Number,
    value: Schema.Number, reductions: Schema.Number, baseline: Schema.Boolean,
  })),
});

export function engineSeries(builds: readonly Entry[], since: number, byCode: boolean): typeof EngineSeries.Type {
  const points = [];
  for (const { at, result, seq, job } of builds) {
    if ("reason" in result || (byCode && result.codeBytes <= 0)) continue;
    const value = byCode ? 100 * result.matchedBytes / result.codeBytes : result.exact;
    if (!Number.isFinite(value)) continue;
    // History arrives in sequence order. Retain only the last prior measurement.
    if (at < since) points.length = 0;
    points.push({
      seq, at, plottedAt: Math.max(at, since), baseline: job === "", value,
      reductions: result.changes.filter(({ before, after }) => after < before).length,
    });
  }
  return { byCode, points };
}

const timestamp = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function engineChartModel({ byCode, points }: typeof EngineSeries.Type) {
  const first = points[0]?.plottedAt ?? 0;
  const last = points.at(-1)?.plottedAt ?? first;
  const marks = points.map((point, index): ChartMark => {
    const carried = point.at < point.plottedAt;
    const previous = points[index - 1];
    return {
      x: 6 + 88 * (point.plottedAt - first) / Math.max(1, last - first),
      y: 0,
      kind: carried || point.baseline ? "baseline" : "build",
      heading: carried ? "Carried in" : point.baseline ? "Baseline" : `Build #${point.seq}`,
      when: timestamp.format(point.at),
      matched: point.value,
      diff: previous ? point.value - previous.value : NaN,
      metric: byCode ? "matched code" : "exact functions",
      measures: {},
      regressed: carried ? 0 : point.reductions,
      requeued: 0,
    };
  });
  const start = points[0];
  const labels = start ? [`${start.at < first ? "Carried in · " : ""}${timestamp.format(first)}`] : [];
  if (timestamp.format(last) !== timestamp.format(first)) labels.push(timestamp.format(last));
  return layoutChart(marks, labels, false);
}
