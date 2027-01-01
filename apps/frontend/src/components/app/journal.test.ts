import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import type { Snapshot, Item } from "../../../../engine/view/reader";
import { approvedFalls, awayFromTools, buildQueue, codeRightResults, partialLabels, confirmedChanges, correctionLabel, displayClass, finishedLabel, gateLabel,
  heldReason, judgeAnswers, judgeLabel, lastHour, originLabel, publishedRepairs, repairedFacts, repairLabel, reviewGroups, summary, uniqueTargets,
  verificationLabel, withdrawalReason } from "@/pages/workspace/harness/journalSummary";
import { compilerDeclines, editEvidence, measurementSummary } from "@/pages/workspace/trace/EngineTrace";
import { journalKey, journalStatus, journalStream, mergeJournal, type JournalState } from "./journal";

// The reader's database is server-only. Use recorded response shapes in browser tests.
const item = (id: string, ended: number | null): Item => ({
  id, ended, unit: "one", source: "demo.c", symbol: "repeat", started: 0, place: 1, last: 179000,
  lastCall: 1000, lastTest: 2000, replies: 2, maxReplies: 2, gapMs: 178000, step: "Looking",
  idea: "", tests: 2, perfectTests: 1, initial: 90, best: 100, final: 100, status: ended ? "passed" : "running",
  reason: "", verdict: "natural", exact: true, savedNatural: true, afterRun: false, revision: 1,
});
const blank = (): Snapshot => ({
  instance: "01234567-0000-0000-0000-000000000000", cursor: 1, state: "ok", builds: [], now: 182000,
  last: 179000, since: 0, first: 0, rows: [], tries: [], events: [], tokens: { input: 0, cached: 0, output: 0 },
  snapshot: false, finished: false, replay: false, afterRun: false, recorded: 0, activeCount: 0, places: 1, waiting: null, inferred: false, gate: true, result: undefined,
});

describe("the dashboard journal", () => {
  it("requires the actual reopened function and the matching approved frame fall on the new parent", () => {
    const changed = { unit: "u", symbol: "tick", before: 100, after: 97 };
    const allowed = { unit: "u", function: "tick", from: 100, to: 97, approved: true, change: "frame" };
    const base = { exact: 2, total: 10, matchedBytes: 50, codeBytes: 100, report: "base", changes: [changed] };
    const rechecked = { parent: "head", better: [], falls: [allowed, allowed], facts: [
      { state: "repaired", map: 8 }, { state: "repaired", original: "value" }, { state: "unchanged", map: 9 }] };
    expect(approvedFalls({ ...base, rechecked })).toEqual([changed]);
    expect(approvedFalls({ ...base, repair: true, rechecked })).toEqual([changed]);
    expect(repairedFacts({ ...base, rechecked })).toBe("1 size fixed · 1 value fixed");
    expect(approvedFalls(base)).toEqual([]);
    for (const difference of [{ approved: false }, { unit: "other" }, { change: "code" }, { from: 99 }, { to: 96 }]) {
      expect(approvedFalls({ ...base, rechecked: { ...rechecked, falls: [{ ...allowed, ...difference }] } })).toEqual([]);
    }
  });

  it("distinguishes disagreement, a missing answer and an audit from reviewer fakes", () => {
    const first = { model: "A", verdict: "natural", grade: "supported", why: "Used", hint: "" };
    const second = { model: "B", verdict: "nudge", grade: "trick", why: "Padding", hint: "Remove it" };
    const held = { ...item("h", 1), status: "held", verdict: "held", savedNatural: false, final: null, readings: { first, second } };
    expect(judgeAnswers(held)).toEqual(["Judge 1 · A · proven · Used", "Judge 2 · B · fake · Padding · Hint · Remove it"]);
    expect(heldReason(held)).toContain("disagree");
    expect(heldReason({ ...held, heldReason: "Check the other caller." })).toBe("Check the other caller.");
    expect(judgeLabel("uncertain")).toBe("needs evidence");
    expect(heldReason({ ...held, readings: { first } })).toContain("did not answer");
    expect(reviewGroups([held]).held).toEqual([held]);
    const refused: Item = { ...held, status: "clue", verdict: "nudge", judgeClass: "trick", reviewBy: "audit",
      audit: { accepted: false, reason: "Unnecessary" } };
    expect(gateLabel(refused)).toBe("Audit refused");
    expect(reviewGroups([refused])).toMatchObject({ held: [], reviewer: [], rule: [] });
  });

  it("preserves missing build details across polls, clears them on replacement and avoids false queue entries", () => {
    const issue = { seq: 4, at: 10, job: "done", kind: "refusal" as const, missing: "refusal reason" };
    const merged = mergeJournal({ ...blank(), rows: [item("done", 1)], buildIssues: [issue] }, blank());
    expect(merged.buildIssues).toEqual([issue]);
    expect(buildQueue(merged)).toMatchObject({ pending: 0, otherRefusals: 1 });
    expect(mergeJournal(merged, { ...blank(), instance: crypto.randomUUID() }).buildIssues).toBeUndefined();
  });

  it("labels published code gains with code errors outside the stack frame without counting a match", () => {
    const s = blank();
    const target = { unit: "demo", symbol: "tick" };
    const codeGain = { ...target, bytes: 100, before: 7, after: 4, parent: "base" };
    s.builds.push({ seq: 2, at: 2, job: "first", hash: "", result: {
      exact: 5, total: 10, matchedBytes: 50, codeBytes: 100, report: "gain",
      changes: [{ ...target, before: 90, after: 96 }], codeGain } });
    expect(partialLabels(s).get("first")).toBe("Better code, not finished · Code errors outside the stack frame 7 → 4");
    expect(confirmedChanges(s, (...fields) => fields.some(f => f.includes("Better code")))).toMatchObject({ count: 0, gainCount: 1 });
    expect(codeRightResults(s).count).toBe(0);
    expect(partialLabels({ ...s, builds: [] }).size).toBe(0);
  });

  it("counts each code-right target once until it finishes, including incidental matches and corrections", () => {
    const s = blank();
    const base = { exact: 5, total: 10, matchedBytes: 50, codeBytes: 100, report: "base", changes: [] };
    const target = { unit: "demo", symbol: "tick" };
    const codeRight = { ...target, bytes: 24, parent: "base" };
    const change = { ...target, before: 92, after: 98 };
    s.builds.push({ seq: 1, at: 1, job: "", hash: "", result: base },
      { seq: 2, at: 2, job: "first", hash: "", result: { ...base, changes: [change], codeRight } },
      { seq: 3, at: 3, job: "second", hash: "", result: { ...base, changes: [{ ...change, before: 98, after: 99 }], codeRight } });
    expect(codeRightResults({ ...s, since: 4 })).toEqual({ jobs: new Set(["first", "second"]), count: 1, bytes: 24 });
    expect(confirmedChanges(s, () => true).matches).toEqual([]);
    expect(summary(s).measured).toMatchObject({ exact: 0, code: 0 });
    s.builds.push({ seq: 4, at: 4, job: "other", hash: "", result: { ...base, exact: 6,
      changes: [{ ...change, before: 99, after: 100 }] } });
    expect(codeRightResults(s)).toMatchObject({ count: 0, bytes: 0 });
    expect(codeRightResults({ ...s, builds: s.builds.slice(0, 1) }).jobs.size).toBe(0);
  });

  it("groups an integrated repair in Gains while keeping the exact count and ordinary improvements independent", () => {
    const s = blank();
    const job = { ...item("repair", 2), final: 98, savedNatural: false, exact: false };
    s.rows.push(job);
    const changes = ["a", "b", job.symbol].map(symbol => ({ unit: job.unit, symbol, before: 90, after: 98 }));
    const base = { exact: 5, total: 10, matchedBytes: 50, codeBytes: 100, report: "base", changes: [] };
    const result = { ...base, report: "next", changes, repair: true, matchedBytes: 56 };
    s.builds.push({ seq: 1, at: 1, job: "", hash: "", result: base },
      { seq: 2, at: 2, job: job.id, hash: "", result },
      { seq: 3, at: 3, job: "retry", hash: "", result: { reason: "duplicate" } });
    const group = confirmedChanges(s, () => true);
    expect(group.gains).toEqual([{ ...changes[2], changes, seq: 2, job, repair: true }]);
    expect(repairLabel(group.gainCount)).toBe("Shared repair · 3 functions nearer");
    expect(confirmedChanges(s, symbol => symbol === "b").gains).toEqual(group.gains);
    expect(group.matches).toEqual([]);
    expect([...publishedRepairs(s)]).toEqual([job.id]);
    expect(summary(s).measured).toMatchObject({ exact: 0, code: 6 });
    s.builds[1] = { ...s.builds[1]!, result: { ...base, changes } };
    expect(publishedRepairs(s).size).toBe(0);
    expect(confirmedChanges(s, () => true).gains).toHaveLength(3);
  });

  it("keeps a repair with its worker and clears the compiler count on a replacement result", () => {
    const s = blank();
    const worker = item("worker", null);
    s.rows.push(worker, { ...item("child", null), repairOf: worker.id });
    expect(summary(s).active).toEqual([worker]);
    const detail = { ...s, repairGains: 3, result: { check: { repair: true } } };
    expect(mergeJournal(detail, blank()).repairGains).toBe(3);
    expect(mergeJournal(detail, { ...blank(), result: {} }).repairGains).toBeUndefined();
  });

  it("shows measured edit effects and never treats worker examples as independent support", () => {
    const evidence = editEvidence({ edits: { complete: false, rows: [
      { text: "local", without: "stack only" }, { text: "swap", without: "registers" },
      { group: "dependent", without: "other functions", target: "instructions" },
    ] }, forms: [{ form: "call()", onlyThisRun: true, game: 99 }, { form: "read()", people: 4 }] });
    expect(evidence).toContain("local\nWithout this edit · stack only");
    expect(evidence).toContain("Without this edit · registers");
    expect(evidence).toContain("Without these edits · instructions on target · other functions got worse");
    expect(evidence).toContain("Some edits were not measured");
    expect(evidence).toContain("call() · made in this run, no support");
    expect(evidence).toContain("read() · 4 in earlier human code");
    expect(editEvidence({ forms: [{ form: "legacy", game: 99 }] })).toBe("");
  });

  it("separates gains from applying a repair from changes measured when removing each edit", () => {
    const report = { nearer: [{}, {}, {}, {}, {}], farther: [], edits: { complete: true, rows: [
      { without: "other functions", target: "instructions", nearer: [{}], farther: [{}, {}, {}] },
      { without: "does not compile", nearer: null, farther: null },
    ] } };
    expect(measurementSummary(report)).toBe("5 nearer · 0 farther");
    expect(editEvidence(report)).toContain("Without this edit · instructions on target · 1 nearer · 3 farther");
    expect(editEvidence(report)).toMatch(/Without this edit · does not compile$/);
  });

  it("keeps code and stack changes separate and leaves older compiler declines unclassified", () => {
    const fall = { unit: "game", function: "frame", from: 98.3, to: 98.2, bytes: 4 };
    expect(compilerDeclines([{ ...fall, change: "code" }, { ...fall, change: "frame" }, fall])).toEqual([
      "Code · game · frame 98.3% → 98.2% · 4 bytes",
      "Stack offset · game · frame 98.3% → 98.2% · 4 bytes",
      "Type not recorded · game · frame 98.3% → 98.2% · 4 bytes",
    ]);
    expect(compilerDeclines(undefined)).toEqual([]);
  });

  it("groups shared matches by published build, preserving sibling scores, declines and the function count", () => {
    const s = blank();
    const job = item("fix", 2);
    s.rows.push(job);
    const changes = [
      { unit: "two", symbol: "sibling", before: 89, after: 100 },
      { unit: "one", symbol: job.symbol, before: 99.999, after: 100 },
      { unit: "two", symbol: "frame", before: 98.3, after: 98.2 },
      { unit: "two", symbol: "partial", before: 70, after: 90 },
    ];
    const result = { exact: 7, total: 10, matchedBytes: 70, codeBytes: 100, report: "build", changes };
    s.builds.push({ seq: 1, at: 1, job: "", hash: "", result: { ...result, changes: [] } },
      { seq: 2, at: 2, job: job.id, hash: "", result },
      { seq: 3, at: 3, job: "retry", hash: "", result: { reason: "duplicate" } },
      { seq: 4, at: 4, job: "failed", hash: "", result: { reason: "made others worse", declines: [changes[2]!] } });
    const group = confirmedChanges(s, () => true);
    expect(group.matches).toEqual([{ ...changes[1], changes, seq: 2, job }]);
    expect(finishedLabel(group.count)).toBe("2 functions finished");
    expect(group.breakages.map(c => c.symbol)).toEqual(["frame"]);
    expect(group.gains.map(c => c.symbol)).toEqual(["partial"]);
    expect(confirmedChanges(s, symbol => symbol === "sibling").matches).toEqual(group.matches);
    expect(confirmedChanges({ ...s, since: 3 }, () => true).count).toBe(0);
    const replaced = mergeJournal(s, { ...blank(), instance: crypto.randomUUID(), generation: 10 });
    expect(confirmedChanges(replaced, () => true).count).toBe(0);
  });

  it("counts outstanding holds separately from published matches", () => {
    const held = { ...item("held", 1), status: "held", verdict: "held", savedNatural: false, final: null };
    const s = { ...blank(), rows: [held] };
    expect(summary(s)).toMatchObject({ held: 1, saved: [] });
    expect(summary({ ...s, rows: [{ ...held, status: "settled" }] }).held).toBe(0);
  });

  it("separates rule and reviewer fakes by current job, leaving unclassified nudges unattributed", () => {
    const clue = { ...item("old", 1), verdict: "nudge", status: "clue", final: null, savedNatural: false };
    const reviewer: Item = { ...clue, id: "review", judgeClass: "trick" };
    const rule: Item = { ...reviewer, id: "rule", reviewBy: "rule" };
    const rows = [rule, reviewer, clue, { ...clue, id: "unknown", status: "withdrawn" }];
    expect(rows.map(gateLabel)).toEqual(["Fake · former rule", "Fake · reviewer", "", "fake"]);
    expect(reviewGroups(rows)).toEqual({ all: rows, held: [], rule: [rule], reviewer: [reviewer] });
    const updated = mergeJournal({ ...blank(), rows }, { ...blank(), rows: [item("rule", 2)] });
    expect(reviewGroups(updated.rows)).toMatchObject({ rule: [], reviewer: [reviewer] });
    expect(updated.rows).toHaveLength(4);
  });

  it("labels only withdrawn legacy nudges as fake and retains the original review note", () => {
    const old = { ...item("old", 1), verdict: "nudge", status: "withdrawn", reason: "Earlier review note" };
    expect(judgeLabel(displayClass(old))).toBe("fake");
    expect(withdrawalReason(old)).toContain("reason not recorded");
    expect(withdrawalReason(old)).toContain(old.reason);
    expect(displayClass({ ...old, status: "clue" })).toBeUndefined();
    expect(withdrawalReason({ ...old, judgeClass: "trick" })).toBe(old.reason);
  });

  it("labels only recorded judge classes and summarizes measured alternatives separately from placements", () => {
    expect(["supported", "plausible", "trick", "natural", undefined].map(judgeLabel))
      .toEqual(["proven", "looks real", "fake", "", ""]);
    expect(measurementSummary({ alternatives: { tried: 12, exact: [] }, relocations: { tried: 0, exact: [] } }))
      .toBe("0 of 12 alternative edits matched");
    expect(measurementSummary({ alternatives: { tried: 3, exact: [{}] }, relocations: { tried: 1, exact: [] } }))
      .toBe("1 of 3 alternative edits matched · 0 of 1 relocation matched");
    expect(measurementSummary({ state: "cannot tell" })).toBe("cannot tell");
  });

  it("counts every function below 100% in the latest full report, independent of targets and jobs", () => {
    const s = blank();
    expect(summary(s).below100).toBeNull();
    const base = { report: "base", changes: [], exact: 7, total: 10, matchedBytes: 70, codeBytes: 100 };
    s.builds.push({ seq: 1, at: 1, job: "", hash: "", result: { ...base, targets: 1 } });
    s.rows.push(item("one", 2), item("retry", 3));
    expect(summary(s).below100).toBe(3);
    s.builds.push({ seq: 2, at: 4, job: "one", hash: "", result: { ...base, exact: 8 } },
      { seq: 3, at: 5, job: "retry", hash: "", result: { reason: "duplicate" } });
    expect(summary({ ...s, since: 6 }).below100).toBe(2);
    s.builds.push({ seq: 4, at: 7, job: "later", hash: "", result: { ...base, exact: 6 } });
    expect(summary(s).below100).toBe(4);
  });

  it("shows current lead capacity independently of historical places and the chart period", () => {
    const s = { ...blank(), activeCount: 90, lead: { workers: 100, waiting: 40, waitingImports: 0, batches: [], latest: [], queued: [] } };
    const label = () => journalStatus({ key: "", range: "all", snapshot: s, offline: false }).label;
    expect(label()).toBe("LIVE · 90/100 busy · 40 waiting");
    s.lead.workers = 20;
    expect(label()).toBe("LIVE · 90 active · limit 20 · 40 waiting");
    s.lead.workers = 0;
    expect(label()).toBe("DRAINING · 90 active · 40 waiting");
    s.activeCount = 0;
    expect(label()).toBe("PAUSED · 0 active · 40 waiting");
  });

  it("shows which build passed a clean check and when that result no longer covers the latest build", () => {
    const recent = [{ id: 1, status: "verified" as const, build: 7, at: 100, ms: 900, differences: 0, manual: 0, revision: "a" }];
    const verification = { blockedAt: 0, covered: 7, failures: 0, recent };
    const s = { ...blank(), verification };
    expect(verificationLabel(s, 7)).toContain("Clean build #7 · verified");
    expect(verificationLabel(s, 8)).toContain("Newer builds unverified");
    verification.blockedAt = 6;
    expect(verificationLabel(s, 7)).toContain("Integration stopped at #6");
    expect(verificationLabel(blank())).toBe("");
  });

  it("measures signed net functions over a full hour and keeps retry jobs out of the rate", () => {
    const s = { ...blank(), now: 4_000_000, since: 3_900_000 };
    s.rows.push(item("old", 5), item("one", 500_000), item("retry", 600_000), item("active", null));
    const report = (seq: number, at: number, exact: number) => ({
      seq, at, job: "one", hash: "", result: { exact, total: 100, matchedBytes: 10, codeBytes: 20, report: "test", changes: [] },
    });
    s.builds.push(report(1, 300_000, 50));
    expect(lastHour(s).rate).toBeNull();
    s.builds.push(report(2, 450_000, 53), { seq: 3, at: 470_000, job: "retry", hash: "", result: { reason: "duplicate" } });
    expect(lastHour(s)).toMatchObject({ jobs: 2, natural: 1, rate: 3 });
    s.builds.push(report(4, 500_000, 49));
    expect(lastHour(s).rate).toBe(-1);
    expect(lastHour({ ...s, state: "unavailable" }).rate).toBeNull();
    expect(lastHour({ ...s, builds: s.builds.slice(1) }).rate).toBeNull();
  });

  it("attributes signed changes to accepted imports, separately from workers and the correction", () => {
    const s = { ...blank(), now: 4_000_000, beforeCorrection: 64,
      correction: { at: 330_000, through: 1, nudges: 14, unsure: 0 } };
    s.rows.push(item("worker", 510_000), { ...item("file", 720_000), importFile: "input.json" },
      { ...item("search", 810_000), searchSolved: true });
    const report = (seq: number, at: number, job: string, exact: number) => ({
      seq, at, job, hash: "", result: { exact, total: 100, matchedBytes: 10, codeBytes: 20, report: "test", changes: [] },
    });
    s.builds.push(report(1, 300_000, "", 50), report(2, 500_000, "worker", 51),
      { seq: 3, at: 600_000, job: "file", hash: "", result: { reason: "conflict" } },
      report(4, 700_000, "file", 54), report(5, 710_000, "file", 53));
    s.builds.push(report(6, 800_000, "search", 55));
    expect(lastHour(s)).toMatchObject({ rate: 5, fromImports: 2, imports: 1, fromSearch: 2, searches: 1, unknown: 0 });
    expect(s.rows.map(originLabel)).toEqual(["Worker", "Import · input.json", "Search"]);
    s.rows.push({ ...item("again", 900_000), recheckOf: "worker" });
    s.builds.push(report(7, 901_000, "again", 57));
    expect(originLabel(s.rows[3]!)).toBe("Patch recheck");
    expect(lastHour(s)).toMatchObject({ rate: 7, fromImports: 2, imports: 1, fromRechecks: 2, rechecks: 1, fromSearch: 2 });
    expect(correctionLabel(s)).toContain("64 → 50 exact");
    expect(correctionLabel(s)).toContain("14 marked as nudges");
    expect(correctionLabel({ ...s, correction: { ...s.correction, withdrawn: 3 } })).toContain("3 withdrawn");
  });

  it("labels the journal source independently of the selected trace and earlier recorded jobs", () => {
    const s = { ...blank(), afterRun: true, recorded: 100, activeCount: 84, rows: [item("old", 1)] };
    const state = { key: "job=old", range: "hour", snapshot: s, offline: false };
    expect(journalStatus(state).label).toBe("LIVE · 84 workers");
    expect(journalStatus({ ...state, offline: true }).label).toMatch(/^OFFLINE/);
    expect(journalStatus({ ...state, snapshot: null }).label).not.toContain("LIVE");
    s.activeCount = 1;
    expect(journalStatus(state).label).toBe("LIVE · 1 worker");
    s.activeCount = 0;
    expect(journalStatus(state).label).toBe("LIVE · 0 workers");
  });

  it("distinguishes a finished recording, a partial snapshot and a replay", () => {
    const last = new Date(2026, 11, 30, 17, 21, 15);
    const time = last.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const s = { ...blank(), snapshot: true, last: last.getTime() };
    const state = { key: "", range: "all", snapshot: s, offline: false };
    expect(journalStatus(state).label).toBe("RECORDING · ended " + time);
    s.activeCount = 2;
    expect(journalStatus(state).label).toBe("RECORDING · recorded " + time);
    s.replay = true;
    expect(journalStatus(state).label).toBe("REPLAY · 2 workers");
    s.finished = true;
    expect(journalStatus(state).label).toBe("REPLAY · ended " + time);
  });

  it("keeps historical worker models out of the current run label", () => {
    const s = blank();
    s.rows = [
      { ...item("old", 1), afterRun: true, model: "gpt-6.3-astra", thinking: "high" },
      { ...item("live", null), model: "claude-opus-5-6", thinking: "high" },
    ];
    expect(summary(s).models).toBe("claude-opus-5-6 · high");
    s.rows[1]!.ended = 200;
    expect(summary(s).models).toBe("claude-opus-5-6 · high");
  });

  for (const stall of ["fetch", "body"]) {
    it.effect(`aborts a stalled ${stall} and resumes from the last displayed job and build`, () => Effect.gen(function* () {
      const before = blank();
      before.rows.push(item("one", null));
      before.builds.push({ seq: 7, job: "other", at: 5, hash: "", result: { reason: "conflict" } });
      const next = { ...blank(), cursor: 2, rows: [item("one", 12000)] };
      const requests: URLSearchParams[] = [];
      const readings: JournalState[] = [];
      let aborted = false;
      const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
        requests.push(new URL(String(url), "http://localhost").searchParams);
        if (requests.length !== 2) return Response.json(requests.length === 1 ? before : next);
        const pending = new Promise<never>((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
        if (stall === "fetch") return pending;
        const response = new Response();
        response.json = () => pending;
        return response;
      });
      try {
        const fiber = yield* journalStream("", "all").pipe(
          Stream.take(3), Stream.runForEach(state => Effect.sync(() => { readings.push(state); })), Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        expect(aborted).toBe(true);
        expect(readings.map(r => r.offline)).toEqual([false, true, false]);
        expect(readings[1]!.snapshot).toEqual(before);
        expect(readings[2]!.snapshot?.rows).toEqual(next.rows);
        expect(readings[2]!.snapshot?.builds).toEqual(before.builds);
        for (const request of requests.slice(1)) {
          expect(request.get("instance")).toBe(before.instance);
          expect(request.get("after")).toBe("1");
          expect(request.get("build")).toBe("7");
        }
        yield* Fiber.join(fiber);
      } finally { mock.mockRestore(); }
    }));
  }

  it("loads fresh events for a trace and keeps independent build updates", () => {
    expect(journalKey({ kind: "workspace", section: "harness", harnessDetail: { kind: "attempt", id: "a b" } })).toBe("job=a%20b");
    const prev = blank();
    prev.rows = [item("a", null), item("b", 12000)];
    prev.events = [{ seq: 1, kind: "start", at: 10, data: "{}" }];
    prev.builds.push({ seq: 1, job: "", at: 1000, hash: "", result: {
      report: "base", changes: [], exact: 1, total: 5, matchedBytes: 100, codeBytes: 500,
    } });
    const next = blank();
    next.rows.push(item("a", 180000));
    next.builds.push({ seq: 2, job: "b", at: 2000, hash: "", result: { reason: "conflict" } });
    const merged = mergeJournal(prev, next);
    expect(merged.rows.map(r => r.ended)).toEqual([180000, 12000]);
    expect(merged.events).toHaveLength(1);
    expect(merged.builds).toHaveLength(2);
    expect(summary(merged).measured?.latest.seq).toBe(1);
    expect(mergeJournal(merged, { ...blank(), state: "unavailable" }).builds).toHaveLength(0);
    expect(mergeJournal(merged, { ...blank(), instance: "abcdef00-0000-0000-0000-000000000000" }).rows).toHaveLength(0);
  });

  it("keeps active jobs across the window and counts repeat wins once by unit and function", () => {
    const s = blank();
    s.rows.push(item("a", 1), item("b", 3), item("c", 4), item("d", null));
    s.since = 2;
    const { active, saved } = summary(s);
    expect(active.map(r => r.id)).toEqual(["d"]);
    expect(awayFromTools(s, active[0]!)).toBe(true);
    expect(saved.map(r => r.id)).toEqual(["b", "c"]);
    expect(uniqueTargets(saved)).toBe(1);
    expect(uniqueTargets([...saved, { ...item("e", 5), unit: "two" }])).toBe(2);
  });

  it("separates waiting matches from refusals, duplicates and unavailable history", () => {
    const s = blank();
    s.rows.push(item("a", 2), item("retry", 3), item("lost", 5), item("copy", 6));
    s.rows.push({ ...item("earlier", 1), symbol: "omitted by next audit", integration: { seq: 2, reason: "conflict" } });
    s.builds.push(
      { seq: 2, at: 5, job: "lost", hash: "", result: { reason: "made others worse",
        declines: [{ unit: "one", symbol: "other", before: 96, after: 90 }] } },
      { seq: 3, at: 6, job: "copy", hash: "", result: { reason: "duplicate" } },
    );
    expect(buildQueue(s)).toEqual({ pending: 1, reasons: "1 made others worse", otherRefusals: 0 });
    expect(buildQueue({ ...s, since: 7 })).toEqual({ pending: 1, reasons: "", otherRefusals: 0 });
    expect(buildQueue({ ...s, state: "unavailable" }).pending).toBeNull();
    expect(buildQueue({ ...s, gate: false }).pending).toBeNull();
  });
});
