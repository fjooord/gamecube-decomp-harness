import type { Entry, Measurement } from "./history"

export const codePercent = (m: Measurement) => 100 * m.matchedBytes / m.codeBytes
type Point = Entry & { result: Measurement }
const measured = (e: Entry): e is Point => "report" in e.result

// Carry the most recent measurement across the range boundary. Refusals do not change the totals.
export function progress(builds: readonly Entry[], since: number) {
  const measuredBuilds = builds.filter(measured)
  const latest = measuredBuilds.at(-1)
  if (!latest) return null
  const inRange = builds.filter(b => b.at >= since)
  const points = inRange.filter(measured)
  const prior = measuredBuilds.findLast(b => b.at < since)
  const start = prior ?? points[0]
  if (!start) return null
  const refused = inRange.filter(b => "reason" in b.result && b.result.reason !== "duplicate")
  const duplicates = inRange.filter(b => "reason" in b.result && b.result.reason === "duplicate")
  const drops = points.flatMap(b => b.result.changes.filter(c => c.after < c.before).map(c => ({ job: b.job, ...c })))
  return { start, latest, points, inRange, refused, duplicates, drops,
    exact: latest.result.exact - start.result.exact,
    code: codePercent(latest.result) - codePercent(start.result) }
}
