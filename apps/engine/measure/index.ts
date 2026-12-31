import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { sandbox } from "../sandbox"
import { anchor, entries, historyPath, outcome, type Entry, type Outcome } from "./history"

type Candidate = { job: string; unit: string; symbol: string; patch: string }
const hash = (p: string) => new Bun.CryptoHasher("sha256").update(p).digest("hex")
const target = ({ unit, symbol }: Candidate) => JSON.stringify([unit, symbol])

// Use the saved check, not a test score, an earlier review, or the job's closing status.
// A failed write-up can still have a saved patch.
export function candidates(db: Database, after = 0) {
  return db.query<Candidate, [number, number]>(`
    SELECT j.id job, json_extract(e.data,'$.unit') unit, j.symbol, json_extract(j.result,'$.check.patch') patch
    FROM job j JOIN event e ON e.job=j.id AND e.kind='start'
    WHERE (? = 0 OR j.id IN (SELECT job FROM event WHERE rowid > ? AND kind='closed'))
      AND j.ended IS NOT NULL AND json_extract(j.result,'$.check.status')='passed'
      AND json_extract(j.result,'$.check.score_after')=100
      AND json_extract(j.result,'$.check.review.verdict')='natural'
      AND length(json_extract(j.result,'$.check.patch'))>0
    ORDER BY j.ended,j.rowid`).all(after, after)
}

export function recorder(history: Database, first: string) {
  // One small insert per build. A closed history must also open read-only on
  // macOS, where a copied WAL database can require writable shared memory.
  history.run(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS build (
    seq INTEGER PRIMARY KEY, journal TEXT NOT NULL, at INTEGER NOT NULL,
    job TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL)`)
  const saved = entries(history, first)
  const jobs = new Map(saved.map(row => [row.job, row]))
  const functions = new Set<string>(), hashes = new Set<string>()

  function remember(c: Candidate) {
    functions.add(target(c))
    hashes.add(hash(c.patch))
  }
  function record(c: Candidate | null, result: Outcome) {
    const job = c?.job ?? ""
    const row: Entry = { seq: jobs.size + 1, at: Date.now(), job, hash: c ? hash(c.patch) : "", result }
    // An explicit sequence also stops two collectors from advancing different copies.
    history.run("INSERT INTO build VALUES (?,?,?,?,?,?)",
      [row.seq, first, row.at, job, row.hash, JSON.stringify(result)])
    jobs.set(job, row)
    if (c && "report" in result) remember(c)
    return row
  }
  return { saved, record, remember, seen: (c: Candidate) => jobs.has(c.job),
    duplicate: (c: Candidate) => functions.has(target(c)) || hashes.has(hash(c.patch)) }
}

export const measure = Effect.fn("engine.measure")(function* (db: Database, game: string, image: string, follow: boolean, from?: string) {
  const first = yield* Effect.try(() => anchor(db))
  if (!first) return yield* Effect.fail(new Error("The journal has no jobs yet"))
  const history = yield* Effect.acquireRelease(
    Effect.try(() => new Database(historyPath(db), { create: true })), h => Effect.sync(() => h.close()))
  const log = yield* Effect.try(() => recorder(history, first))
  const box = yield* sandbox({ game, image, commandSeconds: 300 })
  const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/build.py").text())
  const targets = from ? yield* Effect.tryPromise(() => Bun.file(from).json()) : undefined
  const run = (mode: string, c?: Candidate) => box.exec(["python3", "-c", script], JSON.stringify({ mode, ...c, targets: mode === "start" ? targets : undefined }))
    .pipe(Effect.flatMap(s => Effect.try(() => JSON.parse(s))))
  const build = (mode: string, c?: Candidate) => run(mode, c).pipe(Effect.flatMap(Schema.decodeUnknownEffect(outcome)))
  const base = yield* build("start")
  if ("reason" in base) return yield* Effect.fail(new Error("Baseline: " + base.reason))
  const original = log.saved[0]?.result
  if (!original) yield* Effect.try(() => log.record(null, base))
  else if (!("report" in original) || original.report !== base.report || original.revision !== base.revision)
    return yield* Effect.fail(new Error("Prepared game differs from the recorded baseline"))

  // Restart on a fresh clone. Reapply only successful patches, then reproduce the last report.
  const cursor = () => db.query<{ last: number }, []>("SELECT coalesce(max(rowid),0) last FROM event").get()!.last
  let after = cursor()
  const byJob = new Map((yield* Effect.try(() => candidates(db))).map(c => [c.job, c]))
  let last = base
  for (const row of log.saved.slice(1)) {
    if (!("report" in row.result)) continue
    const c = byJob.get(row.job)
    if (!c || hash(c.patch) !== row.hash || (yield* run("restore", c)).reason)
      return yield* Effect.fail(new Error("Cannot restore the measured patch set"))
    log.remember(c)
    last = row.result
  }
  if (last !== base) {
    const restored = yield* build("verify")
    if (!("report" in restored) || restored.report !== last.report)
      return yield* Effect.fail(new Error("Cannot reproduce the last combined report"))
  }
  let batch = [...byJob.values()]
  for (;;) {
    for (const c of batch) {
      if (log.seen(c)) continue
      const result = log.duplicate(c) ? { reason: "duplicate" as const } : yield* build("add", c)
      const row = yield* Effect.try(() => log.record(c, result))
      console.log(new Date(row.at).toISOString(), c.job, "reason" in result ? result.reason : result.exact + "/" + result.total)
    }
    if (!follow) break
    byJob.clear()
    yield* Effect.sleep("5 seconds")
    const next = cursor()
    batch = next === after ? [] : yield* Effect.try(() => candidates(db, after))
    after = next
  }
}, Effect.scoped)
