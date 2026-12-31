import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { testPageProps } from "@/components/details-rail/_lib/test-props";
import { framePartAnswers } from "../trace/EngineTrace";
import { JournalPage } from "./JournalPage";
import { auditFalls, confirmedChanges, lastHour, summary, type Item, type Snapshot } from "./journalSummary";
import { engineChartModel, engineSeries } from "./subphases/run/components/progress-panel/_lib/engine-series";

const job: Item = {
  id: "audit", unit: "one", source: "demo.c", symbol: "tick", importFile: "demo", started: 1000, ended: 2100,
  place: 1, last: 2100, lastCall: null, lastTest: null, replies: 0, maxReplies: 0, gapMs: 0, step: "Integrated",
  idea: "", tests: 0, perfectTests: 0, initial: 100, best: null, final: 99.61236, status: "passed",
  reason: "", verdict: "natural", audit: { accepted: true, reason: "Removed an unsupported edit" },
  exact: false, savedNatural: false, afterRun: false, revision: 1,
};
const change = { unit: "one", symbol: "tick", before: 100, after: 99.61236 };
const loss = { unit: "one", function: "tick", from: 100, to: 99.61236, approved: true, change: "frame", bytes: 24 } as const;
const proof = { before: 100, after: 99.61236, parent: "previous", falls: [loss] };
const base = { report: "base", exact: 8, total: 10, matchedBytes: 40, codeBytes: 100, changes: [] };
const removal = { ...base, exact: 7, changes: [change], auditProof: proof };
const snapshot = (): Snapshot => ({
  instance: "01234567-0000-0000-0000-000000000000", state: "ok", cursor: 4, now: 3601000, last: 2100, first: 1, since: 0, rows: [job],
  tries: [], events: [], tokens: { input: 0, cached: 0, output: 0 }, result: undefined,
  snapshot: false, finished: false, replay: false, afterRun: false, recorded: 0, activeCount: 0, places: 1,
  waiting: null, inferred: false, gate: true, builds: [
    { seq: 1, at: 1, job: "", hash: "", result: base },
    { seq: 2, at: 1100, job: "no-loss", hash: "", result: { ...base, auditProof: { ...proof, after: 100, falls: [] } } },
    { seq: 3, at: 2000, job: job.id, hash: "", result: removal },
    { seq: 4, at: 2100, job: "retry", hash: "", result: { reason: "audit removal refused" } },
  ],
});
const props = (s: Snapshot, detail = false) => testPageProps({
  route: { kind: "workspace", section: "harness", harnessSub: "run",
    ...(detail && { harnessDetail: { kind: "attempt" as const, id: job.id } }) },
  journal: { snapshot: s, range: "all", key: detail ? "job=" + job.id : "", offline: false },
});

describe("Journal audit evidence", () => {
  it("keeps linked losses in the graph and separates audit corrections from worker regressions", () => {
    const s = snapshot();
    expect(lastHour(s)).toMatchObject({ rate: -1, fromImports: 0, fromAudit: -1, natural: 0 });
    expect(engineChartModel(engineSeries(s.builds, 0, false)).marks.at(-1))
      .toMatchObject({ heading: "Audit correction #3", diff: -1, matched: 7 });
    expect(summary({ ...s, since: 2001 }).corrections).toEqual([]);
    const partial = { ...change, before: 99.9 };
    expect(auditFalls({ ...removal, changes: [partial], auditProof: { ...proof, falls: [{ ...loss, from: 99.9 }] } }))
      .toEqual([partial]);
    expect(auditFalls({ ...removal, changes: [{ ...change, unit: "two" }, { ...change, after: 98 }] })).toEqual([]);
    s.builds.push({ seq: 5, at: 2200, job: "ordinary", hash: "", result: { ...base, changes: [change] } });
    expect(confirmedChanges(s, () => true).breakages.map(c => c.seq)).toEqual([5]);
  });

  it.effect("shows audit jobs with and without losses and the level of the next waiting job", () =>
    Effect.gen(function*() {
      const s = snapshot();
      const target = { id: 8, unit: "one", symbol: "demo", state: "waiting", effort: "xhigh", note: null, job: null };
      s.lead = { workers: 50, waiting: 1, queued: [target], latest: [target], batches: [], waitingImports: 0 };
      const scene = yield* HtmlScene.make(JournalPage, props(s));
      scene.expect(Locator.text("Audit corrections · 2 · 1 reopened")).toExist()
        .expect(Locator.text("one · tick · 100% → 99.61236%")).toExist()
        .expect(HtmlLocator.role("tab", { name: "Breakages (0)" })).toExist()
        .expect(Locator.text("#8 · waiting · xhigh")).toHaveCount(2);
    }));

  it.effect("labels the audit in the trace and shows its full-build scores", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(JournalPage, props(snapshot(), true));
      scene.expect(Locator.text("Taken out by the audit")).toExist()
        .expect(Locator.text("one · tick · 100% → 99.61236%")).toExist();
    }));

  it("distinguishes a judge who found no support from missing, pending or duplicate answers", () => {
    const parts = [{ id: "p" }];
    const first = { frame_parts: [{ id: "p", fact: "none." }] };
    expect(framePartAnswers(parts, first, undefined, true)[0]).toContain("Judge 2 · Checking");
    expect(framePartAnswers(parts, first, undefined)[0]).toContain("Judge 2 · No answer recorded");
    expect(framePartAnswers(parts, first, { frame_parts: [...first.frame_parts, ...first.frame_parts] })[0])
      .toContain("Judge 2 · Multiple answers recorded");
    expect(framePartAnswers(undefined, first, first)).toEqual([]);
  });

  it.effect("matches both answers to the pending part IDs and clears them before another review", () =>
    Effect.gen(function*() {
      const s = snapshot();
      s.builds = [];
      const { audit, ...worker } = job;
      s.rows = [{ ...worker, verdict: "held", status: "held" }];
      const first = { frame_parts: [{ id: "a", fact: "none" }, { id: "b", fact: "Type", where: "map" }] };
      const second = { frame_parts: [{ id: "b", fact: "Size", where: "table" }, { id: "a", fact: "Use", where: "line 4" }] };
      s.events = [
        { seq: 1, at: 1, kind: "review-pending", data: JSON.stringify({ first,
          frameParts: [{ id: "a", file: "a.c", line: 1 }, { id: "b", file: "b.c", line: 2 }] }) },
        { seq: 2, at: 2, kind: "review", data: JSON.stringify({ first, second, verdict: "held" }) },
        { seq: 3, at: 3, kind: "review", data: JSON.stringify({ first: {}, second: {}, verdict: "natural" }) },
      ];
      const scene = yield* HtmlScene.make(JournalPage, props(s, true));
      scene.expect(Locator.text("Stack-only parts (2)")).toHaveCount(1)
        .expect(Locator.text("Judge 1 · No outside evidence")).toExist()
        .expect(Locator.text("Judge 2 · Use · line 4")).toExist()
        .expect(Locator.text("Judge 2 · Size · table")).toExist();
    }));
});
