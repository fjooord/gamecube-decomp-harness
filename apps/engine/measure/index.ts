import { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { Effect, Exit, Schema, Scope, Semaphore } from "effect"
import { importEvidence, logArgs, logDirectory } from "../tries"
import { sandbox, type Sandbox } from "../sandbox"
import { importApproval, importTakeout } from "../jobs"
import { completeTargets } from "../lead/schema"
import type { Journal } from "../store"
import type { Check } from "../tools"
import { allRepaired, repairProof, type Gain, type RepairedFact } from "../repair"
import { versionBundle } from "./bundle"
import { anchor, entries, historyPath, outcome, needsProjection, type Entry, type Measurement, type Outcome } from "./history"
import { verifications } from "./verify"
import { switched, switchGame } from "./switch"
import { RunChanges } from "./origin"

type Candidate = { reviewedImpact?: { warnings: readonly string[]; better: unknown[]; falls: Check["falls"] }
  job: string; unit: string; symbol: string; patch: string; repair?: readonly Gain[]; facts?: readonly RepairedFact[]
  codeRight?: 1 | null; codeGain?: 1 | null; allow?: Check["allow"]; takeout?: Check["takeout"]; recheck?: string[]; reviewedParts?: string[] }
const hash = (p: string) => new Bun.CryptoHasher("sha256").update(p).digest("hex")
const target = ({ unit, symbol }: Pick<Candidate, "unit" | "symbol">) => JSON.stringify([unit, symbol])

// Use the saved check, not a test score, an earlier review, or the job's closing status.
// A failed write-up can still have a saved patch.
export function candidates(db: Database, after = 0) {
  return db.query<Candidate & { audit: string | null }, [number, number]>(`
    SELECT j.id job, json_extract(e.data,'$.unit') unit, j.symbol, json_extract(j.result,'$.check.patch') patch,
      j.result->>'$.check.code_right' codeRight, j.result->>'$.check.code_gain' codeGain, j.result->>'$.check.takeout' audit
    FROM job j JOIN event e ON e.job=j.id AND e.kind='start'
    WHERE (? = 0 OR j.id IN (SELECT job FROM event WHERE rowid > ? AND kind='closed'))
      AND j.ended IS NOT NULL AND json_extract(j.result,'$.check.status')='passed'
      AND (json_extract(j.result,'$.check.score_after')=100 OR
        (j.result->>'$.check.fresh'=1 AND (j.result->>'$.check.repair'=1 OR codeRight=1 OR codeGain=1 OR audit IS NOT NULL)
         AND j.result->>'$.check.integrated' IS NOT NULL))
      AND json_extract(j.result,'$.check.review.verdict')='natural'
      AND length(json_extract(j.result,'$.check.patch'))>0
    ORDER BY j.ended,j.rowid`).all(after, after).map(({ audit, ...item }) =>
      audit ? { ...item, takeout: importTakeout(db, item.job, item.patch, audit) } : item)
}

export function recorder(history: Database, first: string) {
  // One small insert per build. A closed history must also open read-only on
  // macOS, where a copied WAL database can require writable shared memory.
  history.run("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE")
  const create = `CREATE TABLE IF NOT EXISTS build (
    seq INTEGER PRIMARY KEY, journal TEXT NOT NULL, at INTEGER NOT NULL,
    job TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL)`
  history.run(create)
  // A job can return after a refusal. Keep the same six columns for old viewers.
  if (history.query("SELECT 1 FROM pragma_index_list('build') WHERE origin='u'").get())
    history.transaction(() => {
      history.run("ALTER TABLE build RENAME TO old_build")
      history.run(create)
      history.run("INSERT INTO build SELECT * FROM old_build; DROP TABLE old_build")
    })()
  const saved = entries(history, first)
  let seq = saved.length
  const jobs = new Set(saved.map(row => row.job))
  const functions = new Map<string, string>(), hashes = new Set<string>()
  const changes = new RunChanges()

  function remember(c: Candidate, result: Measurement) {
    changes.remember(c.patch, result)
    const digest = hash(c.patch)
    if (!result.repair && !result.codeRight && !result.codeGain && !result.auditProof) functions.set(target(c), digest)
    for (const change of result.changes) {
      const key = target(change)
      if (change.after === 100) functions.set(key, digest)
      else if (change.before === 100) {
        // A repair can undo the edit that matched this function.
        const previous = functions.get(key)
        if (previous) hashes.delete(previous)
        functions.delete(key)
      }
    }
    hashes.add(digest)
  }
  function append(row: Entry) {
    if (row.seq !== seq + 1) throw new Error("Gap in combined build history")
    history.run("INSERT INTO build VALUES (?,?,?,?,?,?)",
      [row.seq, first, row.at, row.job, row.hash, JSON.stringify(row.result)])
    jobs.add(row.job)
    seq++
  }
  function record(c: Candidate | null, result: Outcome, save?: (row: Entry) => void) {
    const job = c?.job ?? ""
    const row: Entry = { seq: seq + 1, at: Date.now(), job, hash: c ? hash(c.patch) : "", result }
    save?.(row)
    append(row)
    if (c && "report" in result) remember(c, result)
    return row
  }
  return { saved, record, append, remember, changes, empty: () => seq === 0, seen: (c: Candidate) => jobs.has(c.job),
    duplicate: (c: Candidate) => functions.has(target(c)) || hashes.has(hash(c.patch)) }
}

type Version = { game: string; commit: string; scope: Scope.Closeable; users: number; bundle: ReturnType<typeof versionBundle> }
const release = (version: Version) => Effect.suspend(() =>
  --version.users ? Effect.void : Scope.close(version.scope, Exit.void))

// The journal commits the check and the measurement in one transaction. The
// viewer's sidecar is a projection. Repair a kill between those two writes.
function openHistory(journal: Journal, history: Database, first: string, commit?: () => void) {
  const log = recorder(history, first)
  // The verifier pins its build and reserves its attempt under this same
  // write lock. Hold it from the final check through replacing the projection.
  return history.transaction(() => {
    const requireIdle = () => {
      if (!verifications(history).canReplace())
        throw new Error("Finish clean verification and resolve any mismatch before correcting the game")
    }
    if (commit) {
      requireIdle()
      commit()
    }
    const change = switched(journal.db)
    const rows = journal.db.query<{ data: string }, [number]>(
      "SELECT data FROM event WHERE rowid>? AND kind='integration' ORDER BY rowid").all(change?.seq ?? 0)
    if (change && needsProjection(history, change)) {
      if (!commit) requireIdle() // Repair after the journal committed but the projection did not.
      history.run(`DROP TABLE IF EXISTS before_switch;
        CREATE TABLE before_switch AS SELECT * FROM build; DELETE FROM build;
        CREATE TABLE IF NOT EXISTS build_switch (event INTEGER PRIMARY KEY); DELETE FROM build_switch`)
      history.run("INSERT INTO build_switch VALUES (?)", [change.seq])
      if (change.previous && history.query("SELECT 1 FROM sqlite_master WHERE name='verification'").get()) {
        history.run(`CREATE TABLE IF NOT EXISTS previous_verification AS SELECT 0 AS superseded,* FROM verification WHERE 0`)
        history.run("INSERT INTO previous_verification SELECT ?,* FROM verification", [change.seq])
        history.run("DELETE FROM verification")
      }
      history.run("INSERT INTO build VALUES (1,?,?, '', '',?)",
        [first, change.base.at, JSON.stringify(change.base.result)])
      for (const row of rows) {
        const e: Entry = JSON.parse(row.data)
        history.run("INSERT INTO build VALUES (?,?,?,?,?,?)", [e.seq, first, e.at, e.job, e.hash, JSON.stringify(e.result)])
      }
      return recorder(history, first)
    }
    for (const row of rows) {
      const entry: Entry = JSON.parse(row.data)
      const saved = log.saved[entry.seq - 1]
      if (!saved) {
        log.append(entry)
        log.saved.push(entry)
      } else if (saved.job !== entry.job || saved.hash !== entry.hash || saved.at !== entry.at)
        throw new Error("The journal and build history disagree")
    }
    return log
  }).immediate()
}

export const sharedGame = Effect.fn("engine.sharedGame")(function* (
  journal: Journal, game: string, image: string, from?: string, verdicts?: string, prepared?: string
) {
  const db = journal.db
  const owner = yield* Effect.scope
  const history = yield* Effect.acquireRelease(
    Effect.try(() => new Database(historyPath(db), { create: true })), h => Effect.sync(() => h.close()))
  const first = anchor(db)
  let log = first ? yield* Effect.try(() => openHistory(journal, history, first)) : undefined
  let checks = log && verifications(history)
  const script = yield* Effect.tryPromise(() => Bun.file(import.meta.dir + "/build.py").text())
  const targets = from ? yield* Effect.tryPromise(() => Bun.file(from).json()) : undefined
  const run = (box: Sandbox, mode: string, c?: Candidate, falls?: Check["falls"]) => {
    const started = c && db.query<{ started: number }, [string]>("SELECT started FROM job WHERE id=?").get(c.job)!.started
    return box.exec(["python3", "-c", script], JSON.stringify({ mode, ...c, started, falls, targets: mode === "start" ? targets : undefined }))
      .pipe(Effect.flatMap(s => Effect.try(() => JSON.parse(s))))
  }
  const build = (box: Sandbox, mode: string, c?: Candidate, falls?: Check["falls"]) =>
    run(box, mode, c, falls).pipe(Effect.flatMap(Schema.decodeUnknownEffect(outcome)))
  const initial = yield* Scope.fork(owner)
  const { base, version } = yield* Effect.scoped(Effect.gen(function* () {
    const triesDirectory = verdicts ? yield* logDirectory(db, "replay") : undefined
    const box = yield* sandbox({ game, image, commandSeconds: 300, triesDirectory }, initial)
    const base = yield* build(box, "start")
    if ("reason" in base) return yield* Effect.fail(new Error("Baseline: " + base.reason))
    const original = log?.saved[0]?.result
    if (original && (!("report" in original) || original.report !== base.report || original.revision !== base.revision))
      return yield* Effect.fail(new Error("Prepared game differs from the recorded baseline"))
    const migrated = verdicts && (yield* switchGame(journal, game, box, script, base, !!original, verdicts,
      commit => { log = openHistory(journal, history, first!, commit) }, prepared))
    const byJob = new Map(candidates(db).map(c => [c.job, c]))
    let last = base
    for (const row of log?.saved.slice(1) ?? []) {
      if (!("report" in row.result)) continue
      const c = byJob.get(row.job)
      if (!c || !!c.codeRight !== !!row.result.codeRight || !!c.codeGain !== !!row.result.codeGain || !!c.takeout !== !!row.result.auditProof ||
          hash(c.patch) !== row.hash || (!migrated && (yield* run(box, "restore", c)).reason))
        return yield* Effect.fail(new Error("Cannot restore the measured patch set"))
      log!.remember(c, row.result)
      last = row.result
    }
    if (last !== base && !migrated) {
      const restored = yield* build(box, "verify")
      if (!("report" in restored) || restored.report !== last.report || (last.revision && restored.revision !== last.revision))
        return yield* Effect.fail(new Error("Cannot reproduce the last combined report"))
      last = restored
    }
    // A repeat audit without withdrawals keeps the existing build history.
    // Adopt the new folder only after its baseline and restored report agree.
    if (verdicts && original && !migrated)
      yield* Effect.try(() => db.run("UPDATE lead_settings SET game=? WHERE game<>?", [resolve(game), resolve(game)]))
    const bundle = yield* Effect.cached(versionBundle(game, box.dir))
    return { base, version: { game: box.dir, commit: last.revision!, scope: initial, users: 1, bundle } }
  }))
  let current: Version = version
  // A new journal gets its anchor from its first real job.
  function started() {
    log ??= openHistory(journal, history, anchor(db)!)
    checks ??= verifications(history)
    if (log.empty()) log.record(null, base)
  }
  if (first) started()
  const checkout = Effect.gen(function* () {
    const lease = yield* Scope.fork(yield* Effect.scope)
    const { game, commit, bundle } = yield* Effect.acquireRelease(Effect.sync(() => {
      current.users++
      return current
    }), release).pipe(Scope.provide(lease))
    return { game, commit, bundle, releaseVersion: Scope.close(lease, Exit.void) }
  })
  const dispatch = (job: Parameters<Journal["start"]>[0]) => Effect.gen(function* () {
    const { bundle, ...snapshot } = yield* checkout
    const id = journal.start({ ...job, commit: snapshot.commit })
    started()
    // Imports, verification and the builder always use local copies. Only
    // worker checkouts need a transport from the stored snapshot.
    return { id, snapshot: job.origin === "import" ? snapshot : { ...snapshot, bundle } }
  })
  const writer = yield* Semaphore.make(1)
  let broken = false
  const integrate = (c: Candidate, check: Check, tries: string[] = []) => writer.withPermit(Effect.gen(function* () {
    if (!check.takeout && (check.parts_measured !== true || !check.frame_parts))
      return yield* Effect.fail(new Error("Integration requires a completed frame measurement"))
    const review = check.review
    const takeout = check.takeout && importTakeout(db, c.job, c.patch, JSON.stringify(check.takeout))
    if (takeout && (check.repair || check.allow || check.code_right || check.code_gain || check.support))
      return yield* Effect.fail(new Error("Cannot combine an audit removal with another approval"))
    const allow = check.allow && importApproval(db, c.job, JSON.stringify(check.allow))
    if (check.allow && (!check.fresh || check.code_right || check.code_gain || !allow))
      return yield* Effect.fail(new Error("Only the original import can authorize frame losses"))
    const repair = check.repair === true && check.fresh === true ? repairProof(check) : undefined
    const codeRight = check.code_right === true && check.fresh === true && check.stack_only === true &&
      !check.repair && check.score_before !== null && check.score_after !== null &&
      check.score_before < check.score_after && check.score_after < 100 && !check.falls?.length
    const codeGain = check.code_gain === true && check.fresh === true && !check.code_right && !check.repair &&
      !check.frame_parts?.length && !check.falls?.length && !!check.parts?.length &&
      check.parts.every(p => p.effect === "code" && p.proves.length > 0) && !!check.gain
    if (check.status !== "passed" || (!takeout && (check.code_gain ? !codeGain :
        check.code_right ? !codeRight : check.repair ? !repair : check.score_after !== 100)) ||
        check.patch !== c.patch ||
        (check.falls?.length && check.fresh !== true) || !review ||
        typeof review !== "object" || !("verdict" in review) || review.verdict !== "natural")
      return yield* Effect.fail(new Error("Integration requires a naturally reviewed match, code gain, code-right result or shared repair"))
    if (broken || !log || !checks) return yield* Effect.fail(new Error("Restart the engine to recover the combined history"))
    const gate = checks, recorder = log
    const next = yield* Scope.fork(owner)
    let published = false
    try {
      const built = checks.blocked() ? { result: { reason: "verification failed" as const }, dir: "" } :
        !takeout && log.duplicate(c) ? { result: { reason: "duplicate" as const }, dir: "" } :
        yield* Effect.scoped(Effect.gen(function* () {
          const evidence = importEvidence(db, c.job)
          const triesDirectory = yield* logDirectory(db, evidence)
          const box = yield* sandbox({ game: current.game, image, commandSeconds: 300, triesDirectory }, next)
          const { job, unit, symbol, patch } = c
          const candidate: Candidate = { job, unit, symbol, patch, ...(repair && { repair, facts: allRepaired(check) }) }
          if (codeRight) candidate.codeRight = 1
          if (codeGain) candidate.codeGain = 1
          if (allow) candidate.allow = allow
          if (takeout) candidate.takeout = takeout
          if (triesDirectory || codeGain || allow || check.reasons.length || check.commit !== current.commit) {
            if (check.source_review === true)
              candidate.reviewedImpact = { warnings: check.warnings ?? [], better: Array.isArray(check.better) ? check.better : [], falls: check.falls ?? [] }
            candidate.reviewedParts = check.frame_parts?.map(p => p.id) ?? []
            const support = typeof check.support === "string" ? ["--support", check.support] : []
            candidate.recheck = [...(check.source_review === true ? ["--source-review"] : []), ...tries, ...support, ...logArgs(evidence)]
          }
          return { result: yield* build(box, "add", candidate, check.falls), dir: box.dir }
        }))
      const bundle = yield* Effect.cached(versionBundle(game, built.dir))
      const parent = current
      // A concurrent clean build can fail during Ninja. Serialize only
      // the final decision with its history insert, never either build.
      let result: Outcome
      try {
        result = history.transaction(() => {
          const decision = gate.blocked() ? { reason: "verification failed" as const } : built.result
          recorder.record(c, decision, entry => db.transaction(() => {
            journal.event(c.job, "integration", { ...entry, parent: parent.commit })
            if ("report" in decision) {
              const saved = { ...check, integrated: decision.revision }
              if (decision.auditProof && takeout) {
                const { before, after, falls, parent } = decision.auditProof
                Object.assign(saved, { fresh: true, score_before: before, score_after: after, falls, commit: parent })
                journal.event(c.job, "check", saved)
                journal.event(c.job, "review", { function: c.symbol, patch: c.patch, by: "audit", verdict: "natural",
                  why: takeout.reason, lines: [], ms: 0, takeout, falls })
              }
              journal.accept(c.job, saved)
              completeTargets(db, decision)
            }
          })())
          return decision
        }).immediate()
      } catch (error) {
        broken = true
        return yield* Effect.fail(error)
      }
      if ("report" in result) {
        current = { game: built.dir, commit: result.revision!, scope: next, users: 1, bundle }
        published = true
        yield* Effect.uninterruptible(release(parent))
      }
      return result
    } finally {
      if (!published) yield* Effect.uninterruptible(Scope.close(next, Exit.void))
    }
  }))
  return { checkout, dispatch, integrate, latest: () => current.commit,
    origin: (commit: string | undefined, path: string, text: string) => log?.changes.describe(commit, path, text),
    verificationDue: () => checks?.due(Date.now()) ?? false, blocked: () => checks?.blocked() ?? false }
})

export type SharedGame = Effect.Success<ReturnType<typeof sharedGame>>
