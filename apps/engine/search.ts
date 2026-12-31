import { Effect, Schema } from "effect"
import { targetArgs, type Job } from "./queue"
import type { Sandbox } from "./sandbox"
import type { Journal } from "./store"

const answer = Schema.StructWithRest(Schema.Struct({
  status: Schema.Literals(["matched", "refused", "nearer", "nothing"]),
  score_before: Schema.NullOr(Schema.Number), score: Schema.NullOr(Schema.Number),
  patch: Schema.NullOr(Schema.String), text: Schema.String,
  edits: Schema.Array(Schema.Struct({ path: Schema.String, old: Schema.String, new: Schema.String })),
  helped: Schema.Array(Schema.Unknown)
}), [Schema.Record(Schema.String, Schema.Unknown)])
type Answer = typeof answer.Type

const advice = "A search without a model already tried small edits on this function. Do not test those single edits again. Look for what it cannot do: a missing inline function, a wrong type in a header, or another structure."

function hint(a: Pick<Answer, "text" | "score" | "patch">, reason: string) {
  return [advice, a.text, reason,
    a.patch && `Best search patch${a.score === null ? "" : ", " + a.score + "%"}, not applied:\n${a.patch}`
  ].filter(line => line !== null && line !== "").join("\n")
}

// The target file can stay unchanged for many shared commits. Keep the
// original hint and verdict, without recompiling or asking a reviewer again.
export const search = Effect.fn("engine.search")(function* (job: Job, id: string, journal: Journal,
  current: () => Sandbox, commit: string | undefined, check: (claim: string) => Effect.Effect<{ solved: boolean; reason: string }, unknown>) {
  const box = current()
  const file = (yield* box.exec(["git", "hash-object", "--", job.source])).trim()
  const saved = journal.previousSearch(job, file)
  if (saved) {
    journal.event(id, "search", { unit: job.unit, file, commit, status: "reused", previous: saved.job, ms: 0 })
    return hint(saved, saved.reason)
  }
  const start = Date.now()
  const response = yield* box.exec(["/opt/gc/search", ...targetArgs(job)], "", 30).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(answer))), Effect.result)
  const elapsed = Date.now() - start
  const meta = { unit: job.unit, file, commit, ms: elapsed }
  if (response._tag === "Failure") {
    journal.event(id, "search", { ...meta, status: "error", reason: String(response.failure).slice(0, 1000) })
    return ""
  }
  const a = response.success
  let solved = false, reason = ""
  // A refused match can have a perfect numeric score. It is only a hint.
  if (a.status === "matched" && a.score === 100 && a.patch && a.edits.length && a.edits.every(e => e.path === job.source)) {
    const applied = yield* box.gc(["keep", "--edits"], JSON.stringify({ edits: a.edits })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ kept: Schema.Boolean })))),
      Effect.result)
    if (applied._tag === "Success" && applied.success.kept) {
      const decision = yield* check(a.text)
      solved = decision.solved
      reason = decision.reason
    } else reason = "The search edits could not be applied."
    // Search can change only the target file. Revert formatting too. The
    // original checkout is clean and no worker has been started yet.
    if (!solved) yield* current().exec(["sh", "-ec",
      'git restore --source=HEAD --worktree -- "$(realpath --relative-to=. -- "$1")"', "restore", job.source])
  }
  journal.event(id, "search", { ...a, ...meta, solved, reason })
  return solved ? "" : hint(a, reason)
})
