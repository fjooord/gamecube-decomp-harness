import { expect, test } from "bun:test"
import { reviewPrompt } from "../review"
import { panel } from "../stack-eval/matrix"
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

test("the optional panels cover all twelve distinct reader settings", () => {
  const settings = [undefined, "low", "medium", "xhigh", "sol-low", "sol-high"].flatMap(panel)
  expect(panel()).toEqual([{ model: "claude-opus-5-6", effort: "high" }, { model: "gpt-6.3-astra", effort: "high" }])
  for (const model of ["claude-opus-5-6", "gpt-6.1-sol", "gpt-6.3-astra"]) {
    const levels = settings.filter(r => r.model === model).map(r => r.effort).sort()
    expect(levels).toEqual(["high", "low", "medium", "xhigh"])
  }
  expect(() => panel("typo")).toThrow()
})
