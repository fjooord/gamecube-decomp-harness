import { Effect, Semaphore } from "effect"
import { compareParts } from "./frame-parts"
import { emptyUsage } from "./gateway"
import { review, type Input, type Reviewer } from "./review"
import type { Journal } from "./store"
import type { Check } from "./tools"

export const secondModel = "gpt-6.3-astra"
// One engine process serves the whole pool. Queue before starting the clock
// so a burst cannot consume a reader's budget before it sees the patch.
const secondReaders = Semaphore.makeUnsafe(16)

// A lead may settle one specific patch. A changed edit after a three-way
// merge needs its own pair of readings, even if the target still matches.
export function sameEdits(a: string, b: string) {
  const changes = (patch: string) => patch.replace(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, "index")
    .replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gm, "@@ $1 $2 @@")
  return a === b || (a.startsWith("diff --git ") && changes(a) === changes(b))
}

export const reviewPair = Effect.fn("engine.reviewPair")(function* (
  input: Input, firstReader: Reviewer, secondReader: Reviewer, journal: Journal, id: string, check: Check,
  unavailable: (down: boolean) => void, settlement?: { job: string; patch: string; reason: string },
  coverageGap?: string
) {
  const parts = input.frame_parts ?? []
  if (settlement && sameEdits(settlement.patch, input.patch) &&
      (!parts.length || journal.settledParts(settlement.job, parts))) {
    return { verdict: "natural" as const, why: settlement.reason, lines: [], by: "audit",
      settledJob: settlement.job, usage: emptyUsage(), ms: 0, attempt: 0 }
  }
  const unreadable = (attempt: number, reply: Awaited<ReturnType<Reviewer>>) =>
    journal.event(id, "review-unreadable", { attempt, ...reply })
  const first = yield* review(input, firstReader, (attempt, ms, outage) => {
    unavailable(outage)
    journal.event(id, "review-retry", { attempt, ms })
  }, unreadable)
  if (!check.code_gain && !parts.length && first.verdict === "nudge") return first

  // Only the final review owns the combined usage. If the process dies
  // before that event, Journal.end converts this checkpoint into a hold.
  const evidence = { support: check.support, code_right: check.code_right, code_gain: check.code_gain, repair: check.repair,
    ...(parts.length && { frameParts: parts }) }
  if (!parts.length && first.verdict === "unsure")
    return { ...evidence, first, verdict: "held" as const, why: first.why, lines: [], usage: first.usage, ms: first.ms }
  journal.event(id, "review-pending", { function: input.function, patch: input.patch, commit: check.commit, ...evidence, first })
  const start = Date.now()
  const result = yield* secondReaders.withPermit(Effect.suspend(() => {
    journal.event(id, "review-started", { model: secondModel, waitMs: Date.now() - start })
    return review(input, secondReader, (attempt, ms) =>
      journal.event(id, "review-retry", { model: secondModel, attempt, ms }), unreadable, "second")
      .pipe(Effect.timeout(600000))
  })).pipe(Effect.result)
  const second = result._tag === "Success" ? result.success : undefined
  const usage = { ...first.usage }
  if (second) for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += second.usage[key]
  const pair = { first, second, usage, ms: first.ms + (Date.now() - start) }
  if (parts.length && !second)
    return { ...pair, ...evidence, verdict: "held" as const, lines: [], why: "no second reading" }
  if (parts.length && second) {
    const { disputed, unsupported } = compareParts(parts, first.frame_parts, second.frame_parts)
    if (disputed.length) return { ...pair, ...evidence, verdict: "held" as const, lines: [],
      why: "Judges disagree on frame parts " + disputed.map(p => p.id).join(", ") + ".",
      disputedParts: disputed, ...(unsupported.length && { unsupportedParts: unsupported }) }
    if (unsupported.length && !(first.verdict === "nudge" && second.verdict === "nudge"))
      return { ...pair, ...evidence, verdict: "held" as const, lines: [], unsupportedParts: unsupported,
        why: "Missing or inconsistent review evidence for " + unsupported.map(p => p.id).join(", ") + ". " +
          (first.verdict === "unsure" ? first.why : second.verdict === "unsure" ? second.why : "Check both readings.") }
  }
  if (first.verdict === "unsure" || second?.verdict === "unsure")
    return { ...pair, ...evidence, verdict: "held" as const, lines: [], why: first.verdict === "unsure" ? first.why : second!.why }
  if (first.verdict === "nudge") return { ...first, ...pair }
  if (coverageGap && second?.verdict === "natural")
    return { ...pair, ...evidence, verdict: "held" as const, lines: [], why: coverageGap }
  if (second?.verdict === "natural") return { ...first, ...pair }
  return { ...pair, ...evidence, verdict: "held" as const, lines: [], why: second?.why ?? "no second reading" }
})
