import { Effect, Schema } from "effect"
import type { Report } from "./facts"

// Stand-in for the evidence kit in the scripted CLI fixture.
export const scriptedFacts = () => Effect.succeed<Report>({
  job: "script", source: "value.txt", symbol: "demo", revision: "script", scoreAfter: 100,
  state: "code", stackOnly: false, frameOnly: false, exactByPlace: false, orderOnly: false,
  wrongSlots: [], forms: [], calls: [], edits: { complete: true, rows: [{ complete: true, without: "instructions" }] },
  alternatives: { tried: 0, exact: [] }, relocations: { tried: 0, exact: [] }
})

const edits = Schema.NonEmptyArray(Schema.Struct({ path: Schema.String, old: Schema.String, new: Schema.String }))
export const fixture = Schema.Union([
  Schema.Struct({ finish: Schema.Literal("nothing") }),
  Schema.Struct({
    bad: edits, good: edits, idea: Schema.String, expect: Schema.String, lesson: Schema.String
  })
])

export const call = (name: string, args: object) => ({ name, args })
export type Script = Array<ReturnType<typeof call> | { text: string } | { error: string } | { kill: true } | { waitMs: number }>

export function scripted(data: typeof fixture.Type): Script {
  if ("finish" in data) return [
    call("finish", { reason: "No changes in this scripted job." }), { text: "Done." }
  ]
  const variants = [{ id: "control", edits: data.bad }, { id: "candidate", edits: data.good }]
  return [
    call("why", {}),
    call("test_variants", { expect: data.expect, variants }),
    call("test_variants", { idea: data.idea, expect: data.expect, variants }),
    call("keep_variant", { test_id: "$control" }),
    call("finish", { reason: "Check the negative control." }),
    call("bash", { command: "git diff --name-only -z | xargs -0 -r git restore --worktree --" }),
    call("test_variants", { idea: data.idea, expect: data.expect, variants: [variants[1]] }),
    call("keep_variant", { test_id: "$candidate" }),
    call("finish", { reason: "Check the candidate." }),
    call("bash", { command: "echo SHOULD_NOT_EXECUTE" }),
    call("save_lesson", { test_ids: "$tests", observation: data.lesson, reusable_when: data.idea }),
    { text: "Done." }
  ]
}
