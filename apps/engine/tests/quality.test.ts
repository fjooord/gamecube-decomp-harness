import { expect, test } from "bun:test"
import { reviewPrompt } from "../review"
import { rubricPrompt } from "../stack-eval/quality"
import { agentPrompts } from "../view/server"

test("source quality is opt-in offline advice and the dashboard still describes unattended review", () => {
  expect(rubricPrompt()).toBe(reviewPrompt)
  expect(rubricPrompt("evidence")).toBe(reviewPrompt)
  expect(agentPrompts()[2]).toContain(reviewPrompt)
  expect(agentPrompts()[2]).not.toContain(rubricPrompt("quality"))
  expect(rubricPrompt("quality")).not.toBe(reviewPrompt)
  expect(rubricPrompt("quality")).toContain("A single use can clarify")
  expect(rubricPrompt("quality")).toContain("booleans saved just to branch")
  expect(() => rubricPrompt("unknown")).toThrow()
})
