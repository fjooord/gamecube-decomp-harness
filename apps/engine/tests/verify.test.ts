import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { recorder } from "../measure"
import { verifications } from "../measure/verify"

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
