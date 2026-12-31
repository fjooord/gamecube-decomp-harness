import { Effect } from "effect"
import { emptyUsage } from "./gateway"
import { review, type Input, type Reviewer } from "./review"
import type { Journal } from "./store"
import type { Check } from "./tools"

export const secondModel = "gpt-6.3-astra"

// A lead may settle one specific patch. A changed edit after a three-way
// merge needs its own pair of readings, even if the target still matches.
export function sameEdits(a: string, b: string) {
  const changes = (patch: string) => patch.replace(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, "index")
    .replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gm, "@@ $1 $2 @@")
  return a === b || (a.startsWith("diff --git ") && changes(a) === changes(b))
}

export const reviewPair = Effect.fn("engine.reviewPair")(function* (
  input: Input, firstReader: Reviewer, secondReader: Reviewer, journal: Journal, id: string, check: Check,
  unavailable: (down: boolean) => void, settlement?: { job: string; patch: string; reason: string }
) {
  if (settlement && sameEdits(settlement.patch, input.patch)) {
    return { verdict: "natural" as const, why: settlement.reason, lines: [], by: "audit",
      settledJob: settlement.job, usage: emptyUsage(), ms: 0, attempt: 0 }
  }
  const unreadable = (attempt: number, reply: Awaited<ReturnType<Reviewer>>) =>
    journal.event(id, "review-unreadable", { attempt, ...reply })
  const first = yield* review(input, firstReader, (attempt, ms, outage) => {
    unavailable(outage)
    journal.event(id, "review-retry", { attempt, ms })
  }, unreadable)
  if (first.verdict !== "natural") return first

  // Only the final review owns the combined usage. If the process dies
  // before that event, Journal.end converts this checkpoint into a hold.
  journal.event(id, "review-pending", { function: input.function, patch: input.patch,
    commit: check.commit, code_right: check.code_right, repair: check.repair, support: check.support, first })
  const result = yield* review(input, secondReader, (attempt, ms) =>
    journal.event(id, "review-retry", { model: secondModel, attempt, ms }), unreadable, 2).pipe(Effect.result)
  const second = result._tag === "Success" ? result.success : undefined
  const usage = { ...first.usage }
  if (second) for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += second.usage[key]
  const pair = { first, second, usage, ms: first.ms + (second?.ms ?? 0) }
  if (second?.verdict === "natural") return { ...first, ...pair }
  return { ...pair, verdict: "held" as const, lines: [], why: second?.why ?? "no second reading",
    support: check.support, code_right: check.code_right, repair: check.repair }
})
