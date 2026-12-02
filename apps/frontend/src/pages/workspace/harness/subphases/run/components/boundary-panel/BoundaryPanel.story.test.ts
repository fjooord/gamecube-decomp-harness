import { Component } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { testForm, testView } from "@/components/details-rail/_lib/test-props";
import type { BoundaryStepDetail } from "@/lib/boundary-step-detail-types";
import type { Dashboard } from "@/lib/format";
import { BoundaryPanelMessage as M, BoundaryPanelNoDeps, FetchBoundaryStepDetail, WriteDetailClipboard } from "./BoundaryPanel";

const step = (key: string, state: string) => ({ key, state, startedAt: null, finishedAt: null, durationMs: null, detail: null, payload: null });
const dashboard = {
  boundary: {
    current: {
      epochId: "e-1", ordinal: 3, epochStatus: "closing", boundaryStatus: "running", active: true, admittedCount: 4, finishedCount: 4,
      attempts: [{ attempt: 1, reconciled: false, startedAt: null, finishedAt: null, error: null, steps: [step("configure", "done"), step("report_build", "pending")] }],
    },
    recent: [],
  },
} as unknown as Dashboard;
const props = { dashboard, form: testForm, runId: "run-1", view: testView() };
const target = { epochId: "e-1", attempt: 1, step: "configure" };
const detail = { runId: "run-1", epochId: "e-1", ordinal: 3, attempt: 1, step: "configure", window: { from: null, to: null }, stepWindow: { from: null, to: null }, events: [], error: null, artifactDir: null, artifacts: [], stderrLog: null } as BoundaryStepDetail;

describe("BoundaryPanel", () => {
  it.effect("story: a step row opens and closes", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(BoundaryPanelNoDeps, props);
      s.send(M.ClickedStepRow({ rowId: "current:configure" }));
      assert.deepStrictEqual(s.model.expanded, ["current:configure"]);
      s.send(M.ClickedStepRow({ rowId: "current:configure" }));
      assert.deepStrictEqual(s.model.expanded, []);
    }));

  it.effect("story: detail fetches the step, Copy JSON writes it, Escape closes the drawer", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(BoundaryPanelNoDeps, props);
      s.send(M.ClickedStepDetail({ target })).expectExact(FetchBoundaryStepDetail);
      assert.deepStrictEqual(s.pending[0]?.command.args, { form: testForm, runId: "run-1", target });
      assert.deepStrictEqual(s.model.detail, { _tag: "Loading" });
      s.resolve(FetchBoundaryStepDetail, M.SucceededFetchBoundaryStepDetail({ detail }));
      assert.strictEqual(s.model.detail?._tag, "Loaded");
      s.send(M.ClickedCopyJson()).resolve(WriteDetailClipboard, Component.noop);
      s.send(M.PressedEscape());
      assert.deepStrictEqual([s.model.detailTarget, s.model.detail], [null, null]);
    }));

  it.effect("story: a failed fetch shows its reason; a late result after close is dropped", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(BoundaryPanelNoDeps, props);
      s.send(M.ClickedStepDetail({ target })).resolve(FetchBoundaryStepDetail, M.FailedFetchBoundaryStepDetail({ reason: "gone" }));
      assert.deepStrictEqual(s.model.detail, { _tag: "Failed", reason: "gone" });
      s.send(M.ClickedCloseDetail()).send(M.SucceededFetchBoundaryStepDetail({ detail }));
      assert.isNull(s.model.detail);
    }));
});
