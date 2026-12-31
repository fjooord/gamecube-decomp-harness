import { expect, test } from "bun:test"
import { pick } from "../jobs"
import { finish, type Progress } from "../tools"

const start = (): Progress => ({ firstDiff: [], writing: false, deadline: 3000, budgetMs: 3000, repeats: 0 })
const passed = (score_after: number) => ({
  status: "passed" as const, score_before: 92, score_after, patch: String(score_after), reasons: []
})

test("frame-only partials can use evidence in the same turn and stop when exhausted", () => {
  for (const [score, now, stack, stop] of [
    [96, 1999, false, undefined], [96, 2000, false, "passed"],
    [96, 1, true, undefined], [99, 2999, true, undefined], [100, 1, false, "passed"]
  ] as const) {
    const state = start()
    finish(state, passed(score), now, stack)
    expect(state.stop).toBe(stop)
    expect(state.best?.score_after).toBe(score)
  }
  const state = start()
  finish(state, passed(99), 1, true, true)
  expect(state.stop).toBe("frame-only")
  expect(state.best?.score_after).toBe(99)
})

test("a new best resets the count, a rejected patch never replaces it", () => {
  const state = start()
  for (const score of [94, 94, 97, 96]) finish(state, passed(score), 1, false)
  expect(state.stop).toBeUndefined()
  expect(state.repeats).toBe(1)
  finish(state, { ...passed(99), status: "rejected" }, 1, false)
  expect(state.best?.score_after).toBe(97)
  expect(state.repeats).toBe(0)
})

test("both spellings of stack-only stay eligible, one open symbol per source in file order", () => {
  const row = { symbol: "a", unit: "unit", score: 90 }
  const chosen = pick([
    { ...row, symbol: "frame", cls: "stack_only" }, { ...row, symbol: "flag", source: "flag.cpp", stack_only: true },
    { ...row, score: 89, source: "low.cpp" },
    { ...row, score: 100 }, row, { ...row, symbol: "b", source: "unit.cpp" },
    { ...row, symbol: "c", source: "other.cpp" }, { ...row, symbol: "d", source: "last.cpp" }
  ], new Map([["unit", "unit.cpp"]]), 3, 90, 100)
  expect(chosen.map(j => j.symbol)).toEqual(["frame", "flag", "c"])
})
