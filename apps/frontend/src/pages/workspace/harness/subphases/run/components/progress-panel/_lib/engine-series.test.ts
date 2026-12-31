import { describe, expect, it } from "@effect/vitest";
import type { Entry } from "../../../../../../../../../../engine/measure/history";
import { buildDelta } from "../_components/mark-tooltip";
import { visibleMarkLabels } from "../_components/TimelineChart";
import { engineChartModel, engineSeries, testSeries } from "./engine-series";
import { tapeClass } from "./numbers";

function build(seq: number, at: number, exact: number, matchedBytes: number, codeBytes = 200): Entry {
  return {
    seq, at, job: seq === 1 ? "" : String(seq), hash: "",
    result: {
      exact, total: 100, matchedBytes, codeBytes, report: "",
      changes: [{ unit: "u", symbol: "f", before: 10, after: 9 }],
    },
  };
}

const history: Entry[] = [
  build(1, 0, 10, 100),
  build(2, 1000, 11, 105),
  ...(["build failed", "conflict", "duplicate"] as const).map((reason, i) => ({
    seq: i + 3, at: 2100 + i, job: "skip", hash: "", result: { reason },
  })),
  build(6, 3000, 15, 110),
  build(7, 12000, 13, 108),
];

describe("combined builds", () => {
  it("carries the last measurement, skips refusals and spaces steps by elapsed time", () => {
    const series = engineSeries(history, 2000, false);
    expect(series.points[0]).toMatchObject({ at: 1000, plottedAt: 2000 });
    const chart = engineChartModel(series);
    expect(chart.marks.map(m => m.matched)).toEqual([11, 15, 13]);
    expect(chart.marks.map(m => m.diff)).toEqual([NaN, 4, -2]);
    expect(chart.marks.map(m => m.x)).toEqual([6, 14.8, 94]);
    expect(chart.marks[0]).toMatchObject({ heading: "Carried in", regressed: 0 });
    expect(chart.marks[2]).toMatchObject({ regressed: 1, heading: "Build #7" });
    expect(chart.timeLabels).toHaveLength(2);
    expect(visibleMarkLabels(chart.marks)).toEqual([true, false, true]);
    expect(chart.linePoints).toMatch(/^6,/);
    expect(buildDelta(-2, true)).toBe("-2");
  });

  it("plots byte ratios and compares with the previous successful build", () => {
    const chart = engineChartModel(engineSeries([...history, build(8, 13000, 15, 0, 0)], 2000, true));
    expect(chart.marks.map(m => m.matched)).toEqual([52.5, 55, 54]);
    expect(chart.marks.map(m => m.diff)).toEqual([NaN, 2.5, -1]);
    expect(buildDelta(-0.00001, false)).toMatch(/^-/);
    expect(tapeClass(-1)).toBe("text-down");
  });

  it("labels the latest total when two reports nearly coincide", () => {
    const chart = engineChartModel(engineSeries([...history, build(8, 12001, 14, 109)], 2000, false));
    expect(visibleMarkLabels(chart.marks)).toEqual([true, false, false, true]);
  });

  it("does not fabricate builds when the range contains no measurements", () => {
    expect(engineChartModel(engineSeries(history, 13000, false))).toMatchObject({
      hasLine: false, marks: [{ heading: "Carried in", diff: NaN }],
    });
    expect(engineChartModel(engineSeries(history.slice(2, 5), 0, false)).hasData).toBe(false);
  });

  it("keeps actual test numbers and lower scores without counting failures as zero", () => {
    const chart = engineChartModel(testSeries([
      { seq: 0, at: 1, value: 93 }, { seq: 1, at: 2, value: 99 }, { seq: 3, at: 4, value: 95 },
    ]));
    expect(chart.marks.map(m => m.heading)).toEqual(["Initial", "Test 1", "Test 3"]);
    expect(chart.marks[2]).toMatchObject({ diff: -4, matched: 95, metric: "test score" });
  });
});
