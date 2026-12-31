import { Effect, Schema } from "effect"
import type { Check } from "./tools"

const errors = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
const movement = Schema.Struct({
  code_errors_before: errors, code_errors_after: errors,
  unit: Schema.NonEmptyString, function: Schema.NonEmptyString, from: Schema.Number, to: Schema.Number,
  change: Schema.optionalKey(Schema.Literals(["code", "frame"])), family: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString))
})
const gain = Schema.decodeUnknownOption(movement)
export type Gain = typeof movement.Type

// An instruction can change from one wrong value to another while the frame improves.
export function codeGains(better: unknown, recorded = false) {
  if (!Array.isArray(better)) return []
  const legacy = recorded && better.every(r => r && !("code_errors_before" in Object(r)) && !("code_errors_after" in Object(r)))
  const functions = new Set<string>()
  const rows: Gain[] = []
  for (const raw of better) {
    const decoded = gain(raw)
    if (decoded._tag === "None") continue
    const r = decoded.value
    const key = JSON.stringify([r.unit, r.function])
    if (r.change !== "code" || r.to <= r.from || functions.has(key)) continue
    if (!legacy && (r.code_errors_before === undefined || r.code_errors_after === undefined || r.code_errors_after >= r.code_errors_before)) continue
    functions.add(key)
    rows.push(r)
  }
  return rows
}

const fact = Schema.decodeUnknownOption(Schema.Struct({
  unit: Schema.NonEmptyString, function: Schema.NonEmptyString, state: Schema.Literal("repaired"),
  original: Schema.optionalKey(Schema.String)
}))
export type RepairedFact = { unit: string; function: string; state: "repaired"; original?: string }

const repairedRows = (rows: unknown): RepairedFact[] =>
  Array.isArray(rows) ? rows.flatMap(row => {
    const decoded = fact(row)
    return decoded._tag === "Some" ? [decoded.value] : []
  }) : []

// gc proves two kinds of facts outside of the scores. `sizes`: a function that the linker took out has its size
// in the map now, and a caller of the original shows its code. `values`: a function with the right instructions
// uses the number, table or name of the original now.
export const repairedFacts = (check: { readonly [key: string]: unknown }) => ({
  sizes: repairedRows(check.sizes), values: repairedRows(check.values)
})
export const allRepaired = (check: { readonly [key: string]: unknown }) => Object.values(repairedFacts(check)).flat()

export const countGains = (rows: readonly Gain[]) =>
  new Set(rows.map(r => r.family ? "template:" + r.family : JSON.stringify([r.unit, r.function]))).size

// The facts kit measures scores, but only gc knows which losses are frame-only.
// Compare both endpoints, not just the size of the decline.
export function differentFalls(expected: Check["falls"], observed: readonly unknown[], facts = false) {
  const key = (row: Gain) => JSON.stringify([row.unit, row.function])
  const before = new Map((expected ?? []).map(row => [key(row), row]))
  const after = new Map<string, Gain>()
  const differences = new Set<string>()
  const name = (row: Gain) => row.unit + " / " + row.function
  for (const value of observed) {
    const row = gain(value)
    if (row._tag === "None") {
      differences.add("invalid fall")
      continue
    }
    const item = row.value, id = key(item)
    const change = item.change ?? (facts ? before.get(id)?.change ?? "code" : undefined)
    if (change !== "code") continue
    if (after.has(id)) differences.add(name(item))
    after.set(id, item)
  }
  for (const [id, row] of before) {
    if (row.change !== "code") continue
    const other = after.get(id)
    if (!other || Math.abs(row.from - other.from) > 0.05 + 1e-12 || Math.abs(row.to - other.to) > 0.05 + 1e-12)
      differences.add(name(row))
    after.delete(id)
  }
  for (const row of after.values()) differences.add(name(row))
  return [...differences]
}

const header = /\.(?:h|hpp|inc)$/
const pathOf = (part: string) => /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? ""
const parts = (patch: string) => patch.split(/(?=^diff --git )/m)

export function assessRepair(check: Check) {
  if (check.status !== "passed" || check.score_after === null)
    return { reason: "A shared repair must pass the compiler check." }
  if (check.score_after >= 100) return { reason: "A shared repair needs an unfinished target." }
  if (!Array.isArray(check.worse) || check.worse.length)
    return { reason: "A shared repair must have no unapproved losses." }
  // Only the engine supplies support, and only for a prepared import.
  const prepared = !!check.support && check.fresh === true
  if (check.falls?.length && !prepared) return { reason: "A worker repair cannot lower any score." }
  // A repaired size or value is a proof outside of the scores, so none has to move. As in gc, only frame falls may stand beside it: of an
  // unfinished function, or of a finished one that the owner allowed.
  if (allRepaired(check).length && !check.falls?.some(f => f.change !== "frame" || (f.approved ? !check.allow : f.from >= 100)))
    return { proof: codeGains(check.better) }
  const paths = parts(check.patch).map(pathOf)
  const rows = codeGains(check.better)
  if (!paths.some(path => header.test(path))) {
    if (!prepared) return { reason: "A worker repair must change a shared header." }
    if (!paths.every(path => path.endsWith(".cpp")))
      return { reason: "A repair import without a shared header can change only .cpp files." }
    if (check.falls?.some(f => !check.allow || f.approved !== true || f.change !== "frame") ||
        !Array.isArray(check.better) || rows.length !== check.better.length)
      return { reason: "A .cpp-only repair must improve every changed function by code and cannot lower any score." }
  }
  if (countGains(rows) < 3) return { reason: "A shared repair needs three independent code gains." }
  return { proof: rows }
}

export const repairProof = (check: Check) => assessRepair(check).proof

// Preserve the worker's target file. Only add callers after a regression or
// a failed build. The compiler can name a source file or its Ninja object.
const maxChecks = 4
export function repairSearch(source: string) {
  const tried = new Map<string, Check | undefined>()
  return (changes: string, latest: () => string,
    run: (patch: string) => Effect.Effect<{ job: string; check: Check | undefined }, unknown>, whole = false) => Effect.gen(function* () {
    // A repaired size or value proves the patch as it is. Its body often stands in the target's own file.
    if (whole) {
      const key = latest() + changes
      if (tried.has(key)) return
      const { job, check } = yield* run(changes)
      if (check?.integrated) return { job, rest: "" }
      tried.set(key, check)
      return
    }
    const files = parts(changes)
    const shared = new Set(files.filter(f => pathOf(f) !== source && header.test(pathOf(f))))
    if (!shared.size) return
    let checks = 0
    for (;;) {
      const patch = files.filter(f => shared.has(f)).join("")
      const key = latest() + patch
      if (!tried.has(key)) {
        if (++checks > maxChecks) return
        const { job, check } = yield* run(patch)
        if (check?.integrated) return { job, rest: files.filter(f => !shared.has(f)).join("") }
        tried.set(key, check)
      }
      const check = tried.get(key)
      const callers = files.filter(f => !shared.has(f) && pathOf(f) !== source && /\.(?:cp|cpp|c)$/.test(pathOf(f)))
      if (!check || !callers.length) return
      if (check.status === "rejected" && check.score_after === null) {
        const errors = check.reasons.join("\n")
        const needed = callers.filter(f => {
          const path = pathOf(f)
          return errors.includes(path) || errors.includes(path.replace(/\.[^.]+$/, ".o"))
        })
        // Some build failures have no usable path. Try the whole caller set once.
        for (const f of needed.length ? needed : callers) shared.add(f)
      } else if (check.falls?.length || (Array.isArray(check.worse) && check.worse.length)) {
        shared.add(callers[0])
      } else return
    }
  })
}
