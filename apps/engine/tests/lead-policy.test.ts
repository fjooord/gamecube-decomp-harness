import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const leadGuide = readFileSync(join(import.meta.dir, "..", "LEAD.md"), "utf8")

test("the lead guide keeps an empty round in continuous exploration mode", () => {
  expect(leadGuide).toContain("An empty waiting queue is a refill point, not a stop.")
  expect(leadGuide).toContain("One round ending, an empty queue, or a batch with no new evidence is not decompilation completion.")
  expect(leadGuide).toContain("If no new evidence exists, use the naive fallback")
  expect(leadGuide).toContain("until the game's open-target count reaches zero or Ford explicitly pauses the run")
  expect(leadGuide).not.toContain("## Retry only with new evidence")
})
