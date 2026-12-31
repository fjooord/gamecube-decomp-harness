import { Schema } from "effect"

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
