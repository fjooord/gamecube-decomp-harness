import { expect, test } from "bun:test"
import { Effect } from "effect"
import { forJudge, type Report } from "../facts"
import { AgentHost } from "../mcp"
import { system, workerPrompt, writeUp } from "../prompt"
import { inspection, inspectionLimit, precedentGuide, question, reviewPrompt } from "../review"
import { inspectionBudget } from "../review-cli"
import { Journal } from "../store"
import { agentPrompts } from "../view/server"
import { Reader } from "../view/reader"
import { work } from "../worker"

const flagMatrix: Array<{ accessor: boolean; tries: boolean }> = [
  { accessor: false, tries: false },
  { accessor: true, tries: false },
  { accessor: false, tries: true },
  { accessor: true, tries: true }
]

test.each(flagMatrix)("worker standards require evidence and stay concise for %o", flags => {
  const text = workerPrompt(flags)
  expect(text.split(/\s+/).length).toBeLessThan(600)
  expect(text).not.toContain("{{")
  for (const term of ["C++98", "libs/", "JSystem", "<System/DummyStrings.hpp>", "symbols.txt", "mario.MAP",
    "UNUSED", "MarNameRefGen", "groupID + 0", "stack padding", "affected callers", "getPosition()", "independent reviewer"])
    expect(text).toContain(term)
  expect(text).toContain("Never target frame size or offsets")
  expect(text).toContain("Never invent helpers or overloads")
  expect(text).toContain("Cite independent evidence for each edit")
  expect(text).not.toContain("does not count")
  expect(text).not.toContain("fake matches even at 100%")
  expect(text).not.toContain("needs proof from finish")
  expect(text.includes("test_accessor (/opt/gc/accessor)")).toBe(flags.accessor)
  expect(text.includes("Shared evidence from finish")).toBe(flags.tries)
  expect(text.includes("Stack layout alone cannot justify a rewrite")).toBe(!flags.tries)
})

test("default worker system prompt matches both flags off", () => {
  expect(system).toBe(workerPrompt({ accessor: false, tries: false }))
})

test("reviewer instructions encode the whole-change contract, tools and live8 inspection limits", () => {
  expect(inspectionLimit).toBe(40)
  expect(reviewPrompt).toBe(question + "\n" + inspection)
  expect(reviewPrompt).not.toContain("{{")
  expect(reviewPrompt).toContain("At most 40 inspections.")
  for (const term of ["untouched callers", "side edit", "untrusted", "impact({})", 'section:"users"', 'section:"gaps"',
    "diff({unit, symbol", "groupID + 0", "getPosition()", "only the stack", "positive evidence", "specific missing check",
    "unchanged pre-run definition", "cannot justify a neighboring rewrite", "independent fact supporting this exact edit", '"fact":"none","where":""'])
    expect(reviewPrompt).toContain(term)
  expect(precedentGuide).toContain("inconclusive")
  expect(precedentGuide).toContain("never as proof of fabrication")
  expect(inspectionBudget().maxCalls).toBe(50)
})

test("dashboard preview and facts guide deliver current worker, write-up and reviewer prompts", () => {
  const [workerPreview, writeUpPreview, reviewerPreview] = agentPrompts()
  expect(workerPreview).toBe(workerPrompt({ accessor: true, tries: true }))
  expect(writeUpPreview).toBe(writeUp("<outcome>"))
  expect(reviewerPreview).toBe(reviewPrompt + "\n\nWhen the input includes facts.edits.rows[].precedents\n" + precedentGuide)
  expect(agentPrompts(system)).toEqual([system, writeUpPreview, reviewerPreview])

  const hit = {
    form: "getTicks()", receiver: "self" as const, access: "read" as const, operation: "return",
    useCount: 1, file: "timer.cpp", line: 21, function: "Clock::step", percent: 100 as const, start: 20, source: "{ return getTicks(); }"
  }
  const report: Report = {
    job: "one", symbol: "tick", source: "timer.cpp", revision: "abc", scoreAfter: 100,
    state: "stack only", frameOnly: true, stackOnly: true, exactByPlace: true, orderOnly: false,
    calls: [], wrongSlots: [], forms: [], alternatives: { tried: 0, exact: [] }, relocations: { tried: 0, exact: [] },
    edits: { complete: true, rows: [{ without: "stack only", complete: true, precedents: [hit], searched: { queries: [] } }] }
  }
  expect(forJudge(report).guide.precedents).toBe(precedentGuide)
})

test("worker CLI path injects probed standards into the session journal and viewer preview", async () => {
  const job = { symbol: "demo", unit: "demo", source: "demo.cpp" }
  const script = [{ name: "finish", args: { reason: "Done.", out_of_ideas: true } }, { text: "Done." }]
  for (const flags of flagMatrix) {
    const journal = new Journal(":memory:")
    const id = journal.start(job)
    const probeOutput = (flags.accessor ? "accessor\n" : "") + "--parts parts_measured" + (flags.tries ? " --tries N" : "")
    try {
      await Effect.runPromise(work(job, id, journal, {
        model: "claude-opus-5-6", thinking: "high", contextWindow: 1000000, image: "gc-engine-test", commandSeconds: 5,
        open: () => Effect.succeed({
          name: "fake",
          exec: () => Effect.succeed(probeOutput),
          gc: args => Effect.succeed(args[0] === "check"
            ? JSON.stringify({ status: "nothing", reasons: [], parts_measured: true, frame_parts: [], score_before: 90, score_after: 90, patch: "" })
            : JSON.stringify({ ...job, function: job.symbol, score: 90, rows: [] }))
        })
      }, () => {}, script).pipe(Effect.provide(AgentHost.layer)))
      const exported = journal.export(id)!
      const expectedPrompt = workerPrompt(flags)
      const recorded = exported.messages.find(m => m.role === "system")?.content
      expect(recorded).toBe(expectedPrompt)
      const reader = new Reader(journal.db)
      reader.read()
      expect(reader.workerPrompt).toBe(expectedPrompt)
      expect(agentPrompts(reader.workerPrompt)[0]).toBe(expectedPrompt)
    } finally {
      journal.db.close()
    }
  }
})
