import type { Item, Snapshot } from "../../../../../engine/view/reader";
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
export const originLabel = (row: Item) => row.recheckOf ? "Patch recheck"
  : row.importFile ? "Import · " + row.importFile : row.searchSolved ? "Search" : "Worker";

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
  const active = s.rows.filter(r => r.ended === null);
  const finished = s.rows.filter(r => r.ended !== null && r.ended >= s.since);
  const saved = finished.filter(r => r.savedNatural);
  const checked = finished.filter(r => r.exact);
  const measured = progress(s.builds, s.since);
  // The selector's historical targets omit stack-only differences. This is
  // the whole report, including functions with no source to queue.
  const below100 = measured ? measured.latest.result.total - measured.latest.result.exact : null;
  const workers = active.length ? active : finished.filter(row => s.afterRun || !row.afterRun);
  const models = [...new Set(workers.map(workerModel).filter(Boolean))].join(", ");
  return { active, finished, saved, checked, measured, below100, models };
}
