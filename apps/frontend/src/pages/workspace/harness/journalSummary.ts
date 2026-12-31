import type { Item, Snapshot } from "../../../../../engine/view/reader";
import type { Measurement } from "../../../../../engine/measure/history";
import { codePercent, progress } from "../../../../../engine/measure/progress";
export type { Item, Snapshot };
export { codePercent, progress };

const date = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
export const stamp = (at: number) => date.format(at);
export const signed = (n: number, decimals = 0) => (n > 0 ? "+" : "") + n.toFixed(decimals);
export const formatScore = (n: number | null) =>
  n === null ? "–" : n === 100 ? "100%" : Math.min(99.99, +n.toFixed(2)) + "%";
export const activity = (s: Snapshot) => s.replay ? (s.finished ? "Replay ended" : "Replay")
  : s.snapshot ? "Snapshot" : !s.last ? "Waiting for jobs"
  : s.now - s.last >= 180_000 ? "No events for " + Math.floor((s.now - s.last) / 60_000) + "m" : "Last event";

export const awayFromTools = (s: Snapshot, r: Item) =>
  r.replies >= 2 && s.now - (r.lastCall ?? r.started) >= 180_000;
export const uniqueTargets = (rows: Item[]) => new Set(rows.map(r => JSON.stringify([r.unit, r.symbol]))).size;
export const workerModel = (row: Item) => [row.model, row.thinking].filter(Boolean).join(" · ");
export const judgeLabel = (grade: unknown) =>
  grade === "supported" ? "proven" : grade === "plausible" ? "looks real" : grade === "trick" ? "fake" : "";
// The first withdrawals predate judge classes. Keep the original note and
// verdict in the journal, and apply the display fallback only to withdrawals.
export const displayClass = (row: Item) => row.judgeClass ?? (row.status === "withdrawn" ? "trick" : undefined);
export const reviewLabels = { all: "All", rule: "Fake · former rule", reviewer: "Fake · reviewer" };
const fakeSource = (grade: unknown, by: unknown) =>
  grade === "trick" ? by === "rule" ? "rule" : "reviewer" : undefined;
export function reviewLabel(grade: unknown, by: unknown) {
  const source = fakeSource(grade, by);
  return source ? reviewLabels[source] : judgeLabel(grade);
}
export const gateLabel = (row: Item) => row.judgeClass
  ? reviewLabel(row.judgeClass, row.reviewBy) : judgeLabel(displayClass(row));
// Only recorded verdicts can identify who caught a fake. Legacy withdrawals
// still appear in All, without guessing a source from the display fallback.
export function reviewGroups(all: Item[]) {
  const groups: Record<keyof typeof reviewLabels, Item[]> = { all, rule: [], reviewer: [] };
  for (const r of all) {
    const source = fakeSource(r.judgeClass, r.reviewBy);
    if (source) groups[source].push(r);
  }
  return groups;
}
export const withdrawalReason = (row: Item) => row.judgeClass && row.reason ? row.reason
  : "Judge reason not recorded" + (row.reason ? " · Earlier withdrawal · " + row.reason : "");
export const originLabel = (row: Item) => row.repairOf ? "Worker repair" : row.recheckOf ? "Patch recheck"
  : row.importFile ? "Import · " + row.importFile : row.searchSolved ? "Search" : "Worker";

type Change = Measurement["changes"][number];
export const finished = (c: Change) => c.before < 100 && c.after === 100;
export const finishedLabel = (count: number) => count + (count === 1 ? " function finished" : " functions finished");
export const repairLabel = (count: number) => "Shared repair · " + count + (count === 1 ? " function nearer" : " functions nearer");
export const nearer = (c: Change) => c.after > c.before && c.after < 100;
// Use the publication decision, never a worker request or a count of improvements.
export const sharedRepair = (m: Measurement) => m.repair === true;
export const publishedRepairs = (s: Snapshot) => new Set(s.builds.flatMap(b =>
  "report" in b.result && sharedRepair(b.result) ? [b.job] : []));
export const codeRightLabel = "Code right, stack open";
export function codeRightResults(s: Snapshot) {
  const jobs = new Set<string>(), open = new Map<string, number>();
  const target = (c: { unit: string; symbol: string }) => JSON.stringify([c.unit, c.symbol]);
  // A later publication may finish the target as a side effect. Count each
  // open target once in the current game, independent of the time filter.
  for (const { job, result } of s.builds) {
    if (!("report" in result)) continue;
    if (result.codeRight) {
      jobs.add(job);
      open.set(target(result.codeRight), result.codeRight.bytes);
    }
    for (const change of result.changes) if (finished(change)) open.delete(target(change));
  }
  return { jobs, count: open.size, bytes: [...open.values()].reduce((sum, n) => sum + n, 0) };
}
export const activeWorker = (row: Item) => row.ended === null && !row.repairOf;

/** The current build series already replaces superseded publications. Match
 * the whole fix before filtering, so finding a sibling preserves its context. */
export function confirmedChanges(s: Snapshot, found: (...fields: string[]) => boolean) {
  type Row = Change & { seq: number; job: Item | undefined; changes?: readonly Change[]; repair?: boolean };
  const matches: Row[] = [], gains: Row[] = [], breakages: Row[] = [];
  const jobs = new Map(s.rows.map(r => [r.id, r]));
  let count = 0, gainCount = 0;
  for (const { at, seq, job: id, result } of s.builds.toReversed()) {
    if (!id || at < s.since || !("changes" in result)) continue;
    const job = jobs.get(id);
    const changes = result.changes.filter(c => c.before !== c.after);
    const repair = sharedRepair(result);
    const visible = changes.filter(c => found(c.symbol, c.unit, id, job?.symbol ?? "",
      job ? originLabel(job) : "", job?.judgeClass ?? "", judgeLabel(job?.judgeClass), repair ? "shared repair" : result.codeRight ? codeRightLabel : ""));
    if (!visible.length) continue;
    const isTarget = (c: Change) => c.unit === job?.unit && c.symbol === job.symbol;
    if (repair) {
      const improvements = changes.filter(nearer);
      const primary = improvements.find(isTarget) ?? improvements[0];
      if (primary) {
        gainCount += improvements.length;
        gains.push({ ...primary, job, seq, changes, repair: true });
      }
    }
    const exact = changes.filter(finished);
    const target = exact.find(isTarget) ?? exact[0];
    if (target) {
      count += exact.length;
      matches.push({ ...target, job, seq, changes });
    }
    for (const c of visible) {
      if (c.after < c.before) breakages.push({ ...c, job, seq });
      else if (!repair && nearer(c)) {
        gainCount++;
        gains.push({ ...c, job, seq });
      }
    }
  }
  return { matches, gains, breakages, count, gainCount };
}

export function verificationLabel(s: Snapshot, latest?: number) {
  const v = s.verification;
  if (v === undefined) return "";
  if (!v) return "Clean build verification unavailable";
  const check = v.recent[0];
  if (!check) return "No clean build recorded";
  const label = "Clean build #" + check.build + " · " + check.status + " · " + stamp(check.at);
  if (v.blockedAt) return "Integration stopped at #" + v.blockedAt + " · " + label;
  if (v.failures) return label + " · " + v.failures + " of 3 errors";
  if (latest && latest > v.covered) return label + " · Newer builds unverified";
  return label;
}

export function correctionLabel(s: Snapshot) {
  const c = s.correction;
  if (!c) return "";
  const current = s.builds.findLast(b => b.seq <= c.through && "report" in b.result)?.result;
  const total = current && "report" in current && s.beforeCorrection !== undefined
    ? s.beforeCorrection.toLocaleString() + " → " + current.exact.toLocaleString() + " exact · " : "";
  const reason = [c.withdrawn ? c.withdrawn + " withdrawn" : "",
    c.nudges ? c.nudges + " marked as nudges" : "", c.unsure ? c.unsure + " marked unsure" : ""]
    .filter(Boolean).join(", ");
  return "Correction · " + stamp(c.at) + " · " + total + "Rebuilt with revised gate verdicts" + (reason ? " · " + reason : "");
}

/** A rolling hour is independent of the chart period. Only comparable
 * whole-game reports can give a rate. Never extrapolate a partial hour. */
export function lastHour(s: Snapshot) {
  const since = s.now - 3_600_000;
  const done = s.rows.filter(r => r.ended !== null && r.ended >= since && r.ended <= s.now);
  const measured = progress(s.builds.filter(b => b.at <= s.now), since);
  const rate = s.state === "ok" && measured && measured.start.at <= since && measured.points.length &&
    measured.points.every(b => b.result.total === measured.start.result.total) ? measured.exact : null;
  const jobs = new Map(s.rows.map(r => [r.id, r]));
  let fromImports = 0, fromRechecks = 0, fromSearch = 0, unknown = 0;
  if (rate !== null && measured) {
    let previous = measured.start.result.exact;
    for (const b of measured.points) {
      const delta = b.result.exact - previous;
      const job = jobs.get(b.job);
      if (job?.importFile) fromImports += delta;
      else if (job?.recheckOf) fromRechecks += delta;
      else if (job?.searchSolved) fromSearch += delta;
      else if (!job) unknown += delta;
      previous = b.result.exact;
    }
  }
  return {
    rate, fromImports, fromRechecks, fromSearch, unknown, jobs: done.length,
    imports: done.filter(r => r.importFile).length, rechecks: done.filter(r => r.recheckOf).length,
    searches: done.filter(r => r.searchSolved).length,
    natural: uniqueTargets(done.filter(r => r.savedNatural)),
    nudges: done.filter(r => r.verdict === "nudge").length,
    failed: done.filter(r => r.status === "failed").length,
    interrupted: done.filter(r => r.status === "interrupted").length,
  };
}
/** A saved check is pending only until its own integration decision. Pending
 * retries of a function count once, irrespective of the selected time range. */
export function buildQueue(s: Snapshot) {
  const recorded = new Set(s.builds.map(b => b.job));
  // A later audit replays accepted patches only. Earlier refusals still
  // have a decision in the worker journal, even after leaving build history.
  const pending = uniqueTargets(s.rows.filter(r => r.ended !== null && r.savedNatural && !r.integration && !recorded.has(r.id)));
  const reasons = new Map<string, number>();
  for (const b of s.builds) {
    if (b.at < s.since || !("reason" in b.result) || b.result.reason === "duplicate") continue;
    const reason = b.result.reason;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return { pending: s.gate && s.state !== "unavailable" ? pending : null,
    reasons: [...reasons].map(([reason, count]) => count + " " + reason).join(" · ") };
}

export function summary(s: Snapshot) {
  const active = s.rows.filter(activeWorker);
  const finished = s.rows.filter(r => r.ended !== null && r.ended >= s.since);
  const saved = finished.filter(r => r.savedNatural);
  const checked = finished.filter(r => r.exact);
  const held = s.rows.filter(r => r.status === "held").length;
  const measured = progress(s.builds, s.since);
  // The selector's historical targets omit stack-only differences. This is
  // the whole report, including functions with no source to queue.
  const below100 = measured ? measured.latest.result.total - measured.latest.result.exact : null;
  const workers = active.length ? active : finished.filter(row => s.afterRun || !row.afterRun);
  const models = [...new Set(workers.map(workerModel).filter(Boolean))].join(", ");
  return { active, finished, saved, checked, held, measured, below100, models };
}
