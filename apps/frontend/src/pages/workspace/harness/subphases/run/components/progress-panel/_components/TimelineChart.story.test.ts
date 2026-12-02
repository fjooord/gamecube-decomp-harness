import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ChartMark } from "../_lib/types";
import { TimelineChart, TimelineChartMessage as M, visibleMarkLabels } from "./TimelineChart";

describe("TimelineChart", () => {
  it.effect("story: the hover follows the pointer; a stale leave keeps the newer hover", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(TimelineChart, { dashboard: null });
      s.send(M.EnteredMark({ index: 1 })).send(M.EnteredMark({ index: 2 })).send(M.LeftMark({ index: 1 }));
      assert.strictEqual(s.model.hovered, 2);
      s.send(M.LeftMark({ index: 2 }));
      assert.isNull(s.model.hovered);
    }));

  it("hides a repeated label closer than 8% to the last shown one", () => {
    const mark = (x: number, matched: number) => ({ x, matched }) as ChartMark;
    assert.deepStrictEqual(visibleMarkLabels([mark(0, 90), mark(4, 90), mark(6, 91), mark(20, 91)]), [true, false, true, true]);
  });
});
