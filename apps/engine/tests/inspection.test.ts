import { expect, test } from "bun:test"
import { Effect } from "effect"
import { impactRows, type Report } from "../facts"
import { emptyUsage } from "../gateway"
import { impactPage } from "../inspection"
import { inspectionTools, mcp } from "../mcp"
import type { Reviewer } from "../review"
import { Journal } from "../store"
import { tools } from "../tools"

const job = { symbol: "tick", unit: "mario/Timer", source: "src/Timer.cpp" }
const other = { unit: "mario/MoveBG/MapObjTown", function: "control__13TMapObjSwitchFv", without: "instructions" }
const edit = { file: "include/Timer.h", lines: [4, 5], complete: true, side: true, without: "other functions", target: "nothing changes",
  others: [other], othersCount: 16, unmeasuredUsers: true }
const rows = [...Array.from({ length: 13 }, (_, i) => ({ lines: [i + 10], without: "registers", complete: true })), edit]
const exact = Array.from({ length: 6 }, (_, i) => ({ label: "direct", change: "+" + "x".repeat(401) + i, worse: i }))
const report: Report = {
  job: "one", symbol: job.symbol, source: job.source, scoreAfter: 100, revision: "abc",
  state: "exact", frameOnly: false, stackOnly: false, exactByPlace: null, orderOnly: false,
  edits: { complete: true, rows }, wrongSlots: [], calls: [{ origin: "people", candidates: 999 }],
  forms: [{ form: "reset", people: 2, game: 999 }], alternatives: { tried: 7, exact }, relocations: { tried: 0, exact: [] }
}
const warnings = Array.from({ length: 15 }, (_, i) => "caller " + i)
const changes = Array.from({ length: 23 }, (_, i) => ({ unit: "mario/Clock", function: "read" + i, from: i, to: i + 1 }))
const checked = { status: "passed" as const, score_before: 90, score_after: 100, patch: "patch", parts_measured: true,
  frame_parts: [], reasons: [], files: [job.source, "include/Timer.h"], better: changes, worse: [], warnings, evidence: ["map"] }

test("both readers get the current clean evidence and named diff, without worker powers or test history writes", async () => {
  const journal = new Journal(":memory:")
  try {
    const id = journal.start(job)
    const calls: string[][] = []
    const box = { name: "fixture", exec: () => Effect.succeed("source"),
      gc: (args: string[]) => {
        calls.push(args)
        return Effect.succeed(JSON.stringify(args[0] === "check" ? { ...checked, warnings: ["from worker"] } :
          { unit: args[4], function: args[2], source: "src/MoveBG/MapObjTown.cpp", score: 100, rows: [{ kind: "symbol" }], more: 4 }))
      } }
    const signal = new AbortController().signal
    async function inspect() {
      const invalid = []
      for (const bad of [{ unit: "--rows", symbol: "a" }, { unit: "a", symbol: "--help" }, { unit: "../a", symbol: "b" },
        { unit: "a", symbol: "b\n--rows" }, { unit: "a" }, { symbol: "a" }, { rows: 121 }, { rows: 0 },
        { rows: 2.5 }, { command: "edit" }, { unit: "a", symbol: "a".repeat(1025) }])
        invalid.push(await call("diff", bad))
      for (const bad of [{ section: "__proto__" }, { limit: 101 }, { limit: 0 }, { offset: -1 }, { path: "/tmp" }])
        invalid.push(await call("impact", bad))
      return {
        invalid, summary: JSON.parse(await call("impact", {})),
        warnings: JSON.parse(await call("impact", { section: "warnings", offset: 12 })),
        edits: JSON.parse(await call("impact", { section: "edits", offset: 13 })),
        better: JSON.parse(await call("impact", { section: "better", offset: 20 })),
        named: JSON.parse(await call("diff", { unit: other.unit, symbol: other.function, rows: 5 })),
        target: JSON.parse(await call("diff", {}))
      }
    }
    const answers: Awaited<ReturnType<typeof inspect>>[] = []
    const reader: Reviewer = async () => {
      answers.push(await inspect())
      return { text: JSON.stringify({ verdict: "natural", why: "Read.", lines: [] }), usage: emptyUsage() }
    }
    const { customTools, reviewTools } = tools(job, id, journal, box,
      { firstDiff: [], writing: false, budgetMs: 1, deadline: 1, repeats: 0 }, reader, () => {}, {
        second: reader, facts: () => Effect.succeed(report), verifyMatch: true, recheckPatch: () => Effect.succeed(JSON.stringify(checked))
      })
    const rpc = mcp(inspectionTools(reviewTools), (tool, args) => tool.execute(args, signal))
    async function call(name: string, args: unknown): Promise<string> {
      const request = new Request("http://fixture/mcp", { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args }
      }) })
      return (await (await rpc.fetch(request)).json()).result.content[0].text
    }
    expect(customTools.some(t => t.name === "impact")).toBe(false)
    expect(reviewTools.map(t => t.name).sort()).toEqual(["diff", "draft", "glob", "grep", "impact", "read", "why"])
    for (const name of ["edit", "bash", "test_variants", "test_accessor", "keep_variant", "finish", "save_lesson"])
      expect(await call(name, {})).toContain("unavailable")
    expect(await call("impact", {})).toContain("No patch")
    await customTools.find(t => t.name === "finish")!.execute({ reason: "checked" }, signal)
    expect(answers).toHaveLength(2)
    const [first, second] = answers
    expect(first).toEqual(second)
    expect(first.summary).toMatchObject({ counts: { better: 23, users: 1, gaps: 1, edits: 14, warnings: 15 },
      files: checked.files, editsWithUnmeasuredUsers: 1, omittedOtherRows: 15 })
    expect(first.warnings.rows).toEqual(warnings.slice(12))
    expect(first.edits.rows).toEqual([edit])
    expect(first.better.rows).toEqual(changes.slice(20))
    expect(first.named).toMatchObject({ function: other.function, rows: [{ kind: "symbol" }], more: 4 })
    expect(first.target).toMatchObject({ function: job.symbol })
    for (const answer of first.invalid) expect(answer).toMatch(/required fields|Give both/)
    expect(await call("impact", {})).toContain("No patch")
    expect(await call("diff", {})).toContain("No patch")
    const diff = [["diff", "--function", other.function, "--unit", other.unit, "--rows", "5"],
      ["diff", "--function", job.symbol, "--unit", job.unit, "--rows", "24"]]
    expect(calls).toEqual([["check", "--function", job.symbol, "--unit", job.unit], ...diff, ...diff])
    expect(journal.export(id)?.tests).toEqual([])
  } finally { journal.db.close() }
})

test("impact distinguishes missing users from omitted names and retains full probes and safe provenance", () => {
  const data = impactRows(report, checked)
  expect(data.users).toEqual([{ edit: 13, file: edit.file, user: other }])
  expect(data.gaps).toMatchObject([{ edit: 13, omitted: 15, unmeasuredUsers: true }])
  expect(data.forms).toMatchObject([{ form: "reset", people: 2 }])
  expect(data.forms[0]).not.toHaveProperty("game")
  expect(data.calls).toEqual([{ origin: "people" }])
  expect(data.alternatives).toEqual(exact)
  expect(impactPage(data, {}).guide).toContain("Equal scores do not prove")
  const page = impactPage(data, { section: "alternatives", limit: 3 })
  expect(page.rows).toEqual(exact.slice(0, 3))
  expect(page.next).toEqual({ section: "alternatives", offset: 3, limit: 3 })
  expect(impactPage(data, page.next!)).toMatchObject({ rows: exact.slice(3), next: null })
})

test("page limits preserve oversized rows and allow continuation through the final warning", () => {
  const long = '"\\\n'.repeat(12000)
  const data = impactRows(report, { ...checked, warnings: ["first", long, "last"] })
  let page = impactPage(data, { section: "warnings" })
  expect(page.rows).toEqual(["first"])
  let text = ""
  while (page.next && page.next.offset === 1) {
    page = impactPage(data, page.next)
    expect(JSON.stringify(page).length).toBeLessThan(32000)
    text += page.fragment
  }
  expect(JSON.parse(text)).toBe(long)
  expect(impactPage(data, page.next!)).toMatchObject({ rows: ["last"], next: null })
})
