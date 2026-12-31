import { Schema } from "effect"
import type { Check } from "./tools"

const movement = Schema.Struct({
  unit: Schema.NonEmptyString, function: Schema.NonEmptyString, from: Schema.Number, to: Schema.Number,
  change: Schema.optionalKey(Schema.Literals(["code", "frame"])), family: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString))
})
const gain = Schema.decodeUnknownOption(movement)
export type Gain = typeof movement.Type

export function codeGains(better: unknown) {
  if (!Array.isArray(better)) return []
  const functions = new Set<string>()
  const rows: Gain[] = []
  for (const raw of better) {
    const decoded = gain(raw)
    if (decoded._tag === "None") continue
    const r = decoded.value
    const key = JSON.stringify([r.unit, r.function])
    if (r.change !== "code" || r.to <= r.from || functions.has(key)) continue
    functions.add(key)
    rows.push(r)
  }
  return rows
}

export const countGains = (rows: readonly Gain[]) =>
  new Set(rows.map(r => r.family ? "template:" + r.family : JSON.stringify([r.unit, r.function]))).size

const header = /\.(?:h|hpp|inc)$/
const pathOf = (part: string) => /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? ""
const parts = (patch: string) => patch.split(/(?=^diff --git )/m)

export function repairProof(check: Check) {
  if (check.status !== "passed" || check.score_after === null || check.score_after >= 100 ||
      check.falls?.length || !Array.isArray(check.worse) || check.worse.length ||
      !parts(check.patch).some(part => header.test(pathOf(part)))) return
  const rows = codeGains(check.better)
  if (countGains(rows) >= 3) return rows
}

// Preserve Git's file order, index lines and byte content. A worker's target
// implementation stays in its private checkout, even if a caller shares it.
export function* repairParts(patch: string, source: string) {
  const files = parts(patch)
  const shared = new Set(files.filter(f => pathOf(f) !== source && header.test(pathOf(f))))
  if (!shared.size) return
  const callers = files.filter(f => !shared.has(f) && pathOf(f) !== source && /\.(?:cp|cpp|c)$/.test(pathOf(f)))
  for (let i = 0; ; i++) {
    yield { patch: files.filter(f => shared.has(f)).join(""), rest: files.filter(f => !shared.has(f)).join("") }
    if (i === callers.length) break
    shared.add(callers[i])
  }
}
