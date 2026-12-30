import { fauxAssistantMessage, fauxThinking, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "#pi/model"
import { Schema } from "effect"

const edits = Schema.NonEmptyArray(Schema.Struct({ path: Schema.String, old: Schema.String, new: Schema.String }))
export const fixture = Schema.Union([
  Schema.Struct({ finish: Schema.Literal("nothing") }),
  Schema.Struct({
    bad: edits, good: edits, idea: Schema.String, expect: Schema.String, lesson: Schema.String
  })
])

export const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" })

function answer(context: TranscriptContext) {
  const message = context.messages.at(-1)
  if (message?.role !== "toolResult" || message.isError || message.content[0]?.type !== "text")
    throw new Error("Expected a normal tool answer.")
  return message.content[0].text
}

export function scripted(data: typeof fixture.Type): FauxResponseStep[] {
  if ("finish" in data) return [
    call("finish", { reason: "No changes in this scripted job." }),
    ctx => {
      if (!JSON.stringify(ctx.messages.at(-1)).includes("No gain")) throw new Error("Expected a no-change write-up.")
      return fauxAssistantMessage("Done.")
    }
  ]
  const marker = "Compare both results before deciding."
  const variants = [{ id: "control", edits: [...data.bad] }, { id: "candidate", edits: [...data.good] }]
  let tests: string[] = []
  const keep = (variant: string) => (ctx: TranscriptContext) => {
    const results: { id: string; variant: string }[] = JSON.parse(answer(ctx)).results
    tests = tests.concat(results.map(r => r.id))
    return call("keep_variant", { test_id: results.find(r => r.variant === variant)!.id })
  }
  return [
    call("why", {}),
    ctx => {
      if (!JSON.parse(answer(ctx)).state) throw new Error("why must say how far the function is.")
      return fauxAssistantMessage([fauxThinking(marker), fauxToolCall("test_variants", { expect: data.expect, variants })], { stopReason: "toolUse" })
    },
    ctx => {
      if (!answer(ctx).includes("Name the idea")) throw new Error("Missing idea was accepted.")
      return call("test_variants", { idea: data.idea, expect: data.expect, variants })
    },
    keep("control"),
    () => call("finish", { reason: "Check the negative control." }),
    ctx => {
      if (JSON.parse(answer(ctx)).status !== "rejected") throw new Error("The negative control must be rejected.")
      // Restoring every tracked path also changes Ninja's tool input timestamps.
      return call("bash", { command: "git diff --name-only -z | xargs -0 -r git restore --worktree --" })
    },
    () => call("test_variants", { idea: data.idea, expect: data.expect, variants: [variants[1]] }),
    keep("candidate"),
    () => call("finish", { reason: "Check the candidate." }),
    ctx => {
      const users = ctx.messages.filter(m => m.role === "user")
      const retained = ctx.messages.some(m => m.role === "assistant" &&
        m.content.some(b => b.type === "thinking" && b.thinking === marker))
      if (!retained || users.length !== 2 || !JSON.stringify(users[1]).includes("Final check passed"))
        throw new Error("Expected the write-up message with the original reasoning in context.")
      return call("bash", { command: "echo SHOULD_NOT_EXECUTE" })
    },
    ctx => {
      if (!answer(ctx).includes("Coding tools are off")) throw new Error("Write-up ran a coding tool.")
      return call("save_lesson", { test_ids: tests, observation: data.lesson, reusable_when: data.idea })
    },
    ctx => {
      if (JSON.parse(answer(ctx)).status !== "applied") throw new Error("Lesson was not saved.")
      return fauxAssistantMessage("Done.")
    }
  ]
}
