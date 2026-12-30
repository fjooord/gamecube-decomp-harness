import { expect, test } from "bun:test"
import { Effect } from "effect"
import { retryable } from "../model"
import { review, reviewInput } from "../review"

test("both models retry transport failures but stop on invalid requests and aborts", async () => {
  for (const message of ["400 Bad Request", "invalid_request_error", "context_length_exceeded",
    "The prompt is too long", "AbortError", "403 Forbidden"]) expect(retryable(message)).toBe(false)
  for (const message of ["429 Too many requests", "stream closed", "fetch failed", "503"]) expect(retryable(message)).toBe(true)
  const input = reviewInput({ symbol: "a", source: "file", unit: "unit" }, "patch", "claim", "old", "new")
  const retries: number[] = []
  const result = await Effect.runPromise(Effect.exit(review(input, async () => {
    throw new Error("400 Bad Request")
  }, n => retries.push(n))))
  expect(result._tag).toBe("Failure")
  expect(retries).toBeEmpty()
})

test("review context selects the requested class even when the first hunk changes a helper", () => {
  const source = "void A::control()\n{\n}\n" + "\n".repeat(80) + "void B::control()\n{\n\tmove();\n}\n"
  const input = reviewInput({ symbol: "control__1BFv", source: "b.cpp", unit: "b" }, "@@ -1 +1 @@",
    "claim", source, source.replace("move()", "turn()"))
  expect(input.before).toContain("move()")
  expect(input.after).toContain("turn()")
  expect(input.after).not.toContain("A::control()")
})
