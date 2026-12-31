import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { recorder } from "../measure"
import { verifications } from "../measure/verify"
import { readVerification } from "../measure/history"

test("the read-only viewer observes in-place completion, mismatches and manual recovery without exposing errors", () => {
  const db = new Database(":memory:")
  expect(readVerification(db)).toBeUndefined()
  recorder(db, "first")
  const checks = verifications(db)
  const done = checks.begin(5, "abc", false)
  expect(readVerification(db)?.recent[0].status).toBe("started")
  done({ revision: "abc", equal: false, differences: [{ unit: "u", symbol: "v", before: 100, after: 90 }] })
  expect(readVerification(db)).toMatchObject({ blockedAt: 5, recent: [{ status: "mismatch", differences: 1 }] })
  const ok = { revision: "abc", equal: true, differences: [] }
  checks.begin(4, "abc", true)(ok)
  checks.begin(6, "def", false)(ok)
  expect(readVerification(db)?.blockedAt).toBe(5)
  checks.begin(6, "def", true)(ok)
  expect(readVerification(db)).toMatchObject({ blockedAt: 0, covered: 6 })
  for (let i = 1; i <= 3; i++) {
    checks.begin(7, "ghi", false)({ error: "private diagnostic" })
    const reading = readVerification(db)!
    expect(reading.failures).toBe(i)
    expect(!!reading.blockedAt).toBe(checks.blocked())
    expect(JSON.stringify(reading)).not.toContain("private diagnostic")
  }
  db.close()
})

test("only a new match after the cooldown can trigger a clean verification", () => {
  const history = new Database(":memory:")
  const log = recorder(history, "first")
  const checks = verifications(history)
  const base = { exact: 0, total: 2, matchedBytes: 0, codeBytes: 20, report: "digest", changes: [] }
  const candidate = { job: "a", unit: "u", symbol: "v", patch: "patch" }
  const ok = { revision: "commit", equal: true, differences: [] }
  const hour = 3_600_000
  log.record(null, base)
  expect(checks.due(Date.now())).toBe(false)
  log.record(candidate, { reason: "conflict" })
  expect(checks.due(Date.now())).toBe(false)
  log.record(candidate, { ...base, exact: 1 })
  expect(checks.due(Date.now())).toBe(true)
  checks.begin(3, ok.revision, false)(ok)
  expect(checks.due(Date.now() + hour)).toBe(false)
  log.record({ ...candidate, job: "b" }, { ...base, exact: 2 })
  expect(checks.due(Date.now() + hour - 5000)).toBe(false)
  expect(checks.due(Date.now() + hour)).toBe(true)
  checks.begin(4, ok.revision, false)({ ...ok, equal: false, differences: [{ unit: "u", symbol: "v", before: 100, after: 90 }] })
  expect(verifications(history).blocked()).toBe(true)
  checks.begin(3, ok.revision, true)(ok)
  checks.begin(4, ok.revision, false)(ok)
  expect(checks.blocked()).toBe(true)
  checks.begin(4, ok.revision, true)(ok)
  expect(checks.blocked()).toBe(false)
  history.close()
})

test("a completed failed clean build blocks immediately even with an error diagnostic", () => {
  const db = new Database(":memory:")
  recorder(db, "first")
  const checks = verifications(db)
  checks.begin(2, "abc", false)({ revision: "abc", equal: false, differences: [], error: "clean build failed" })
  expect(checks.blocked()).toBe(true)
  expect(checks.due(Date.now() + 3600000)).toBe(false)
  expect(readVerification(db)).toMatchObject({ blockedAt: 2, failures: 0, recent: [{ status: "mismatch" }] })
  db.close()
})

test("incomplete checks retry the same build, a dead verifier counts, and the third failure locks admission", () => {
  const db = new Database(":memory:")
  const log = recorder(db, "first")
  const base = { exact: 0, total: 1, matchedBytes: 0, codeBytes: 20, report: "digest", changes: [] }
  log.record(null, base)
  log.record({ job: "job", unit: "u", symbol: "v", patch: "patch" }, { ...base, exact: 1 })
  const checks = verifications(db)
  const ok = { revision: "commit", equal: true, differences: [] }
  checks.begin(2, ok.revision, false)({ error: "missing image" })
  expect(checks.due(Date.now())).toBe(false)
  expect(checks.due(Date.now() + 31000)).toBe(true)
  checks.begin(2, ok.revision, false)
  db.run(`UPDATE verification SET result='{"running":999999999}' WHERE id=2`)
  expect(checks.due(Date.now() + 31000)).toBe(true)
  expect(checks.blocked()).toBe(false)
  checks.begin(2, ok.revision, false)({ error: "verification interrupted" })
  expect(verifications(db).blocked()).toBe(true)
  expect(checks.due(Date.now() + 3600000)).toBe(false)
  checks.begin(2, ok.revision, false)(ok)
  expect(checks.blocked()).toBe(true)
  checks.begin(2, ok.revision, true)(ok)
  expect(checks.blocked()).toBe(false)
  expect(checks.due(Date.now() + 3600000)).toBe(false)
  db.close()
})

test("an archived verifier cannot complete a newer attempt even after upgrading a journal", () => {
  const db = new Database(":memory:")
  try {
    db.run(`CREATE TABLE build(seq INTEGER, result TEXT);
      CREATE TABLE verification(id INTEGER PRIMARY KEY, build INTEGER, revision TEXT,
        at INTEGER, ms INTEGER, manual INTEGER, result TEXT);
      CREATE TABLE previous_verification AS SELECT 42 AS superseded,* FROM verification;
      INSERT INTO previous_verification VALUES(42,9,7,'earlier',0,0,0,'{}')`)
    const checks = verifications(db)
    expect(checks.canReplace()).toBe(true)
    const old = checks.begin(12, "old", true)
    const oldId = readVerification(db)!.recent[0].id
    db.run("INSERT INTO previous_verification SELECT 43,* FROM verification; DELETE FROM verification")
    const current = verifications(db).begin(2, "new", true)
    old({ revision: "old", equal: true, differences: [] })
    current({ revision: "new", equal: false, differences: [] })
    expect(checks.blocked()).toBe(true)
    expect(readVerification(db)).toMatchObject({ blockedAt: 2, recent: [{ revision: "new", status: "mismatch" }] })
    expect(oldId).toBeGreaterThan(9)
    expect(readVerification(db)!.recent[0].id).toBeGreaterThan(oldId)
  } finally { db.close() }
})
