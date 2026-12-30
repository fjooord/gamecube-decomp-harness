import { asObject, clock, text, type Dashboard } from "@/lib/format";
import type { ChartMark, ChartModel } from "./types";

// Chart geometry in viewBox units (0-100). Headroom above TOP keeps the
// marker labels inside the box when the line touches the top of the scale.
const CHART_TOP = 24;
const CHART_BASE = 86;
export function chartModel(dashboard: Dashboard | null): ChartModel {
  const timeline = [...(dashboard?.scoreTiers?.timeline ?? [])]
    .filter((point) => point.score !== null && Number.isFinite(Number(point.score)))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const X_START = 6;
  const X_END = 94;
  const x = (index: number) => timeline.length <= 1
    ? X_START
    : X_START + (index / (timeline.length - 1)) * (X_END - X_START);

  const marks: ChartMark[] = [];
  let previousMatched = NaN;
  timeline.forEach((point, index) => {
    const matched = Number(point.score);
    marks.push({
      x: x(index),
      y: 0,
      kind: point.kind,
      heading: text(point.label, point.kind.replace("_", " ")),
      when: clock(point.createdAt),
      matched,
      diff: Number.isFinite(previousMatched) ? matched - previousMatched : NaN,
      measures: asObject(point.measures),
      regressed: 0,
      requeued: 0,
    });
    previousMatched = matched;
  });

  const timeLabels = timeline.length > 0
    ? [timeline[0], timeline[Math.floor((timeline.length - 1) / 2)], timeline[timeline.length - 1]].map((point) => clock(point?.createdAt))
    : [];

  return layoutChart(marks, timeLabels, true);
}

export function layoutChart(marks: ChartMark[], timeLabels: string[], extendEdges: boolean): ChartModel {
  const hasData = marks.length > 0;
  // Zoomed y scale: pad the observed range so a flat line sits mid-chart and
  // small gains still get visible slope.
  const values = marks.map((mark) => mark.matched);
  const rawLow = values.length ? Math.min(...values) : 0;
  const rawHigh = values.length ? Math.max(...values) : 1;
  const pad = Math.max((rawHigh - rawLow) * 0.3, 0.01);
  const low = rawLow - pad;
  const high = rawHigh + pad;
  const y = (value: number) => CHART_BASE - ((value - low) / (high - low)) * (CHART_BASE - CHART_TOP);

  for (const mark of marks) mark.y = y(mark.matched);
  const hasLine = marks.length >= 2;
  const stepPoints = marks.flatMap((mark, index) => {
    const previous = marks[index - 1];
    return previous === undefined
      ? [`${mark.x},${mark.y}`]
      : [`${mark.x},${previous.y}`, `${mark.x},${mark.y}`];
  });
  const first = marks[0];
  const last = marks.at(-1);
  let linePoints = "";
  let areaPoints = "";
  if (hasLine && first && last) {
    if (extendEdges) {
      stepPoints.unshift(`0,${first.y}`);
      stepPoints.push(`100,${last.y}`);
    }
    linePoints = stepPoints.join(" ");
    areaPoints = `${linePoints} ${extendEdges ? 100 : last.x},100 ${extendEdges ? 0 : first.x},100`;
  }
  return { hasData, hasLine, epochCount: Math.max(0, marks.length - 1), linePoints, areaPoints, marks, timeLabels };
}
