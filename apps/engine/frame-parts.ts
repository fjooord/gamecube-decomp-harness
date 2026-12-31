import { Schema } from "effect"

const part = { id: Schema.NonEmptyString, file: Schema.NonEmptyString, line: Schema.Int, hunk: Schema.NonEmptyString }
export const frameParts = Schema.Array(Schema.Struct({ ...part, exact: Schema.Array(Schema.String), moves: Schema.Int,
  same_edit_proved_in: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) }))
export type FrameParts = typeof frameParts.Type
export const measuredParts = Schema.Array(Schema.Struct({
  ...part, effect: Schema.Literals(["code", "map", "frame", "none", "kept", "unproved"]), proves: Schema.Array(Schema.NonEmptyString)
}))

// Read answers separately. A missing or malformed answer is a refusal for
// that part, not a chance to ask for a more favourable verdict on the patch.
const answer = Schema.Struct({ id: Schema.String, fact: Schema.String, where: Schema.optionalKey(Schema.String) })
const decode = Schema.decodeUnknownOption(answer)
function reading(raw: unknown, id: string) {
  if (!Array.isArray(raw)) return
  const rows = raw.filter(row => row?.id === id)
  if (rows.length !== 1) return
  const parsed = decode(rows[0])
  if (parsed._tag === "None") return
  const fact = parsed.value.fact.trim(), where = parsed.value.where?.trim()
  if (/^none\.?$/i.test(fact)) return { id, fact: "none" }
  if (fact && where && !/^(?:none|claim|support(?:\.claim)?|worker claim|lead claim)\.?$/i.test(where))
    return { id, fact, where }
}

export const unsupportedHunks = (parts: FrameParts, answers: unknown) =>
  parts.filter(part => (reading(answers, part.id)?.fact ?? "none") === "none").map(part => part.hunk)

export function compareParts(parts: FrameParts, a: unknown, b: unknown) {
  const disputed = [], unsupported = []
  for (const part of parts) {
    const first = reading(a, part.id), second = reading(b, part.id)
    if (!first || !second || (first.fact === "none" && second.fact === "none"))
      unsupported.push(part)
    else if (first.fact === "none" || second.fact === "none")
      disputed.push({ ...part, first, second })
  }
  return { disputed, unsupported }
}
