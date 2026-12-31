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

/** A rolling hour is independent of the chart period. Only comparable
 * whole-game reports can give a rate. Never extrapolate a partial hour. */
export function lastHour(s: Snapshot) {
  const since = s.now - 3_600_000;
  const done = s.rows.filter(r => r.ended !== null && r.ended >= since && r.ended <= s.now);
  const measured = progress(s.builds.filter(b => b.at <= s.now), since);
  const rate = s.state === "ok" && measured && measured.start.at <= since && measured.points.length &&
    measured.latest.result.total === measured.start.result.total ? measured.exact : null;
  return {
    rate, jobs: done.length,
    natural: uniqueTargets(done.filter(r => r.savedNatural)),
    nudges: done.filter(r => r.verdict === "nudge").length,
    failed: done.filter(r => r.status === "failed" || r.status === "interrupted").length,
  };
}
/** A saved check is pending only until its own integration decision. Pending
 * retries of a function count once, irrespective of the selected time range. */
export function buildQueue(s: Snapshot) {
  const recorded = new Set(s.builds.map(b => b.job));
  const pending = uniqueTargets(s.rows.filter(r => r.ended !== null && r.savedNatural && !recorded.has(r.id)));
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
  const workers = active.length ? active : finished.filter(row => s.afterRun || !row.afterRun);
  const models = [...new Set(workers.map(workerModel).filter(Boolean))].join(", ");
  return { active, finished, saved, checked, measured, models };
}
