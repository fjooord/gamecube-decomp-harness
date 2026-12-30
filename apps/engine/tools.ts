import { defineTool } from "@earendil-works/pi-coding-agent"
import { Type as T, type Static, type TSchema } from "typebox"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import type { Job } from "./queue"
import type { Sandbox } from "./sandbox"
import type { Journal } from "./store"

const text = T.String({ minLength: 1 })
const subject = T.Union([T.Object({ target_stable_key: text }), T.Object({ entity_locator: text })])
const choice = (...values: string[]) => T.Union(values.map(value => T.Literal(value)))
const kind = choice("pr", "discord", "attempt", "wiki", "code")
const lesson = T.Object({ test_ids: T.Array(text, { minItems: 1 }), observation: text, reusable_when: text })
const fact = T.Object({
  subject, type: choice("purpose", "inferred_name", "inferred_type", "data_flow", "state_behavior", "game_mapping"),
  op: choice("write", "clear"), value: T.String(), rationale: text, confidence: T.Number({ minimum: 0, maximum: 0.99 }),
  evidence: T.Array(T.Object({ kind, locator: text, why: text }), { minItems: 1 })
})
const link = T.Object({
  from: subject, to: T.Object({ entity_locator: text }),
  role: choice("implements", "exhibits", "uses", "reads", "writes", "parameter", "typed_as", "related"),
  why: text, kind, locator: text
})
const batch = T.Object({
  idea: T.Optional(T.String({ description: "Required. Name the idea before testing it." })),
  expect: text, variants: T.Array(T.Object({ id: text, patch: text }), { minItems: 1 })
})

const extra = [Schema.Record(Schema.String, Schema.Unknown)] as const
const results = Schema.Struct({
  results: Schema.Array(Schema.StructWithRest(Schema.Struct({
    id: Schema.String, score: Schema.NullOr(Schema.Number), error: Schema.NullOr(Schema.String), ms: Schema.Number,
    decided_by: Schema.Literals(["blood", "real"])
  }), extra))
})
const check = Schema.StructWithRest(Schema.Struct({
  status: Schema.Literals(["nothing", "passed", "rejected"]), reasons: Schema.Array(Schema.String),
  score_before: Schema.NullOr(Schema.Number), score_after: Schema.NullOr(Schema.Number), patch: Schema.String
}), extra)
export type Check = typeof check.Type
export type Progress = { writing: boolean; check?: Check; stop?: string }

const edit = `import sys,json,pathlib
args = json.load(sys.stdin)
path = pathlib.Path(args["path"])
s = path.read_text()
if s.count(args["old"]) != 1: sys.exit("Expected exactly one match.")
path.write_text(s.replace(args["old"], args["replacement"]))
print("Updated", path)`

// Pi owns tool callbacks. Share one runtime, and propagate Pi cancellation to exec.
export const callbacks = ManagedRuntime.make(Layer.empty)
export function tools(job: Job, id: string, journal: Journal, box: Sandbox, state: Progress) {
  function tool<P extends TSchema>(phase: "coding" | "writing" | "both", name: string,
    description: string, parameters: P, action: (input: Static<P>) => Effect.Effect<unknown, unknown>) {
    return defineTool({
      name, label: name, description, parameters, executionMode: "sequential",
      async execute(_, input, signal) {
        const answer = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined })
        if (phase !== "both" && (phase === "writing") !== state.writing)
          return answer(state.writing ? "Coding tools are off during write-up." : "Save library entries during write-up.")
        if (state.stop && !state.writing) return answer("Coding is over.")
        const value = await callbacks.runPromise(action(input), signal ? { signal } : {})
        return answer(typeof value === "string" ? value.slice(0, 32000) : JSON.stringify(value))
      }
    })
  }

  const target = ["--function", job.symbol]
  const tests = (args: Static<typeof batch>) => Effect.gen(function* () {
    const idea = args.idea?.trim()
    if (!idea) return "Name the idea before testing variants."
    const patches = new Map(args.variants.map(v => [v.id, v.patch]))
    if (patches.size !== args.variants.length) return "Give each variant a different ID."
    const raw = yield* box.gc(["test", ...target, "--batch"], JSON.stringify({ variants: args.variants }))
    const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(results))(raw)
    if (parsed.results.length !== patches.size || new Set(parsed.results.map(r => r.id)).size !== patches.size ||
      parsed.results.some(r => !patches.has(r.id))) return "The scorer returned unexpected variant IDs."
    return { results: parsed.results.map(r => ({
      ...r, variant: r.id, id: journal.test(id, idea, args.expect, patches.get(r.id)!, r)
    })) }
  })

  return [
    tool("coding", "read", "Read lines from a file.", T.Object({
      path: text, start: T.Optional(T.Integer({ minimum: 1 })), lines: T.Optional(T.Integer({ minimum: 1 }))
    }), ({ path, start = 1, lines = 200 }) => box.exec(["sed", "-n", `${start},${start + lines - 1}p`, "--", path])),
    tool("coding", "edit", "Replace one unique string.", T.Object({ path: text, old: text, replacement: T.String() }),
      args => box.exec(["python3", "-c", edit], JSON.stringify(args))),
    tool("coding", "grep", "Search file contents by regex.", T.Object({ pattern: text, path: T.Optional(text) }),
      ({ pattern, path = "." }) => box.exec(["rg", "-n", "--", pattern, path])),
    tool("coding", "glob", "List files by glob.", T.Object({ pattern: text }),
      ({ pattern }) => box.exec(["rg", "--files", "-g", pattern])),
    tool("coding", "bash", "Run a shell command in /work.", T.Object({ command: text }),
      ({ command }) => box.exec(["bash", "-c", command])),
    tool("coding", "diff", "Compare this function with its target.", T.Object({ rows: T.Optional(T.Integer({ minimum: 1 })) }),
      ({ rows = 24 }) => box.gc(["diff", ...target, "--rows", String(rows)])),
    tool("coding", "test_variants", "Test one idea with unified diffs against the current tree. Each result.id is a test ID.", batch, tests),
    tool("coding", "keep_variant", "Apply a tested patch.", T.Object({ test_id: text }), ({ test_id }) => {
      const patch = journal.patch(id, test_id)
      return patch ? box.gc(["keep", "--patch"], patch) : Effect.succeed("Use a test ID from this job.")
    }),
    tool("coding", "finish", "Run the final real MWCC check.", T.Object({ reason: text }), ({ reason }) => Effect.gen(function* () {
      const raw = yield* box.gc(["check", ...target])
      const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(check))(raw)
      state.check = result
      journal.event(id, "check", { reason, ...result })
      if (result.status !== "rejected") state.stop = result.status
      return result
    })),
    tool("both", "library", "Look up evidence by symbol, file or text.", T.Object({ query: text }),
      ({ query }) => Effect.sync(() => journal.library(query))),
    tool("writing", "save_lesson", "Save a lesson with test IDs from this job.", lesson,
      data => Effect.sync(() => journal.save(id, "lesson", data))),
    tool("writing", "set_fact", "Write or clear a fact about the game.", fact,
      data => Effect.sync(() => journal.save(id, "fact", data))),
    tool("writing", "link_subjects", "Link a subject to a game entity.", link,
      data => Effect.sync(() => journal.save(id, "link", data))),
    tool("writing", "request_follow_up", "Flag an issue outside this job.", T.Object({ subject, why: text }),
      data => Effect.sync(() => journal.save(id, "follow_up", data)))
  ]
}
