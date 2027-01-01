import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LIBRARY_CHAR_BUDGET } from "../library"
import { Journal } from "../store"

const jobA = { symbol: "TMarDirector::movement", unit: "System/MarDirector", source: "src/System/MarDirector.cpp" }
const jobB = { symbol: "TMario::jump", unit: "Player/Mario", source: "src/Player/Mario.cpp" }
const jobC = { symbol: "TMarDirector::movement_sub", unit: "System/MarDirector", source: "src/System/MarDirector.cpp.bak" }

function makeFact(overrides: Record<string, unknown> = {}) {
  return {
    subject: { target_stable_key: "TMarDirector::movement" },
    type: "purpose",
    op: "write",
    value: "advances director state",
    rationale: "confirmed from call graph",
    confidence: 0.9,
    evidence: [{ kind: "code", locator: "src/System/MarDirector.cpp:42", why: "checked loop" }],
    ...overrides,
  }
}

test("resolves latest fact per subject and type before matching, including overwrites, clears and re-writes", () => {
  const journal = new Journal(":memory:")
  try {
    const a = journal.start(jobA)
    const b = journal.start(jobB)

    // Write v1, then overwrite from another job with reordered subject keys.
    journal.save(a, "fact", makeFact({
      subject: { target_stable_key: "TMarDirector::movement", scope: "game" },
      value: "alpha_only_value",
      rationale: "initial hypothesis",
    }))
    journal.save(b, "fact", makeFact({
      subject: { scope: "game", target_stable_key: "TMarDirector::movement" },
      value: "beta_replacement_value",
      rationale: "updated after caller audit",
    }))
    // Different type on the same subject remains independent.
    journal.save(a, "fact", makeFact({
      subject: { target_stable_key: "TMarDirector::movement", scope: "game" },
      type: "data_flow",
      value: "alpha_only_value_other_type",
    }))

    expect(journal.library("alpha_only_value").map(r => r.id)).toEqual(["fact-3"])
    const updated = journal.library("beta_replacement_value")
    expect(updated).toHaveLength(1)
    expect(updated[0]!.id).toBe("fact-2")
    expect(updated[0]!.symbol).toBe(jobB.symbol)
    expect(updated[0]!.origin).toBe("made in this run")
    expect(updated[0]!.evidence).toEqual(makeFact().evidence)

    // Clearing hides the latest version from both text and blank queries while preserving history rows.
    journal.save(a, "fact", makeFact({
      subject: { target_stable_key: "TMarDirector::movement", scope: "game" },
      op: "clear",
      value: "",
      rationale: "superseded",
    }))
    expect(journal.library("beta_replacement_value")).toHaveLength(0)
    expect(journal.library("").map(r => r.id)).toEqual(["fact-3"])
    expect(journal.db.query("SELECT * FROM fact").all()).toHaveLength(4)

    // Re-writing the same subject+type restores visibility only for the new content.
    journal.save(b, "fact", makeFact({
      subject: { target_stable_key: "TMarDirector::movement", scope: "game" },
      value: "gamma_restored_value",
    }))
    expect(journal.library("beta_replacement_value")).toHaveLength(0)
    expect(journal.library("gamma_restored_value").map(r => r.id)).toEqual(["fact-5"])
  } finally {
    journal.db.close()
  }
})

test("supports exact literal C++/punctuation search, prevents SQL wildcards/injection, and falls back to within-record all-term matching", () => {
  const journal = new Journal(":memory:")
  try {
    const a = journal.start(jobA)
    const b = journal.start(jobB)
    const tA = journal.test(a, "in-place mul", "keeps register", "diff", { id: "v1", score: 100, ms: 5, error: null })
    const tB = journal.test(b, "percent check", "literal pct", "diff", { id: "v2", score: 95, ms: 4, error: null })

    journal.save(a, "lesson", {
      test_ids: [tA],
      observation: "Use operator+= and this->mState with v *= s; array m_arr[0] in r31 and <System/DummyStrings.hpp>.",
      reusable_when: "MWCC splits registers on non-in-place multiply",
    })
    journal.save(b, "lesson", {
      test_ids: [tB],
      observation: "Literal 100% match with _unused and quote ' OR 1=1; DROP TABLE fact; -- marker.",
      reusable_when: "Only in Mario jump",
    })
    journal.save(a, "fact", makeFact({
      value: "exact phrase alpha beta together",
    }))
    journal.save(b, "fact", makeFact({
      subject: { target_stable_key: "TMario::jump" },
      value: "alpha separated from beta by words",
      evidence: [{ kind: "code", locator: "src/Player/Mario.cpp:12", why: "checked jump" }],
    }))

    const literalCases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["TMarDirector::movement", ["fact-1", "lesson-1"]],
      ["src/System/MarDirector.cpp", ["fact-1", "lesson-1"]],
      ["MarDirector.cpp", ["fact-1", "lesson-1"]],
      ["Director::move", ["fact-1", "lesson-1"]],
      ["operator+=", ["lesson-1"]],
      ["this->mState", ["lesson-1"]],
      ["m_arr[0]", ["lesson-1"]],
      ["<System/DummyStrings.hpp>", ["lesson-1"]],
      ["->", ["lesson-1"]],
      ["::", ["fact-2", "fact-1", "lesson-2", "lesson-1"]],
      ["100%", ["lesson-2"]],
      ["%", ["lesson-2"]],
      ["_unused", ["lesson-2"]],
      ["' OR 1=1; DROP TABLE fact; --", ["lesson-2"]],
    ]
    for (const [query, expectedIds] of literalCases) {
      expect(journal.library(query).map(r => r.id).sort()).toEqual([...expectedIds].sort())
    }

    // All-term fallback runs when the literal phrase has no hits, case-insensitively within one record.
    expect(journal.library("TMARDirector::movement m_arr[0] register").map(r => r.id)).toEqual(["lesson-1"])
    expect(journal.library("TMario::jump 100% _UNUSED").map(r => r.id)).toEqual(["lesson-2"])
    // Terms split across two different records must not match.
    expect(journal.library("operator+= _unused")).toHaveLength(0)
    expect(journal.library("operator+= r3")).toHaveLength(0)
    expect(journal.library("operator+= r31").map(r => r.id)).toEqual(["lesson-1"])
    // A single C++ identifier with punctuation is not split when absent.
    expect(journal.library("TMarDirector::nonexistent")).toHaveLength(0)
    // When the exact phrase matches at least one record, all-term fallback does not dilute results.
    expect(journal.library("alpha beta").map(r => r.id)).toEqual(["fact-1"])
    // SQL injection string did not alter the fact table.
    expect(journal.db.query("SELECT count(*) AS n FROM fact").get()).toEqual({ n: 2 })
  } finally {
    journal.db.close()
  }
})

test("ranks exact id, symbol and source ahead of partial and evidence-backed body matches with deterministic recency", () => {
  const journal = new Journal(":memory:")
  try {
    const a = journal.start(jobA)
    const b = journal.start(jobB)
    const c = journal.start(jobC)

    // Use explicit monotonic timestamps so recency assertions are deterministic without wall-clock calls.
    const insertRow = (entry: {
      table: "lesson" | "fact" | "link" | "follow_up"
      jobId: string
      at: number
      data: object
    }) => {
      journal.db.run(`INSERT INTO ${entry.table} VALUES (?,?,?)`, [entry.jobId, entry.at, JSON.stringify(entry.data)])
    }

    // Body mention on jobB (evidence-backed, newest).
    insertRow({
      table: "fact",
      jobId: b,
      at: 5000,
      data: makeFact({
        subject: { target_stable_key: "TMario::jump" },
        value: "calls TMarDirector::movement in src/System/MarDirector.cpp",
      }),
    })
    // Partial symbol/source on jobC (evidence-backed, newer).
    insertRow({
      table: "lesson",
      jobId: c,
      at: 4000,
      data: {
        test_ids: ["t-1"],
        observation: "helper for movement_sub",
        reusable_when: "always",
      },
    })
    // Exact symbol+source on jobA: unbacked follow_up is newer than evidence-backed fact.
    insertRow({
      table: "follow_up",
      jobId: a,
      at: 3000,
      data: {
        subject: { entity_locator: "other" },
        why: "check frame padding",
      },
    })
    insertRow({
      table: "fact",
      jobId: a,
      at: 2000,
      data: makeFact({
        value: "director loop invariant",
      }),
    })
    // Equal-tier, equal-evidence body matches for recency tie-break.
    insertRow({
      table: "lesson",
      jobId: b,
      at: 1000,
      data: {
        test_ids: ["t-old"],
        observation: "shared stack clue",
        reusable_when: "stack",
      },
    })
    insertRow({
      table: "lesson",
      jobId: b,
      at: 2500,
      data: {
        test_ids: ["t-new"],
        observation: "shared stack clue",
        reusable_when: "stack",
      },
    })
    insertRow({
      table: "follow_up",
      jobId: b,
      at: 6000,
      data: {
        subject: { entity_locator: "TMario::jump" },
        why: "shared stack clue without evidence",
      },
    })

    // Exact symbol: jobA evidence-backed fact > jobA unbacked follow_up > jobC partial symbol > jobB body mention.
    expect(journal.library("TMarDirector::movement").map(r => r.id)).toEqual([
      "fact-2",
      "follow_up-1",
      "lesson-1",
      "fact-1",
    ])

    // Exact source: jobA exact source > jobC partial source (.bak) > jobB body mention.
    expect(journal.library("src/System/MarDirector.cpp").map(r => r.id)).toEqual([
      "fact-2",
      "follow_up-1",
      "lesson-1",
      "fact-1",
    ])

    // Body matches: evidence-backed (newest first) beat newer unbacked follow_up.
    expect(journal.library("shared stack clue").map(r => r.id)).toEqual([
      "lesson-3",
      "lesson-2",
      "follow_up-2",
    ])

    // Exact ID match always ranks first.
    expect(journal.library("lesson-2")[0]!.id).toBe("lesson-2")

    // Blank and whitespace queries return recent active entries in deterministic recency order.
    expect(journal.library("").map(r => r.id)).toEqual([
      "follow_up-2",
      "fact-1",
      "lesson-1",
      "follow_up-1",
      "lesson-3",
      "fact-2",
      "lesson-2",
    ])
    expect(journal.library("   \t\n  ").map(r => r.id)).toEqual(journal.library("").map(r => r.id))
  } finally {
    journal.db.close()
  }
})

test("an exact test cited by this lesson outranks a later partial on the same symbol", () => {
  const journal = new Journal(":memory:")
  try {
    const job = journal.start(jobA)
    for (const score of [100, 85]) {
      const id = journal.test(job, "edit", "closer", "diff", { id: "v1", score, ms: 5, error: null })
      journal.save(job, "lesson", { test_ids: [id], observation: "check register use", reusable_when: "loop" })
    }
    expect(journal.library(jobA.symbol).map(r => [r.id, r.has_test_scoring_100])).toEqual([
      ["lesson-1", true], ["lesson-2", false]
    ])
  } finally { journal.db.close() }
})

test("works on read-only viewer connections without schema changes and refreshes cross-connection appends and clears", () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-library-"))
  const dbPath = join(dir, "journal.sqlite")
  const writer = new Journal(dbPath)
  const writer2 = new Journal(dbPath)
  const viewer = new Journal(dbPath, true)
  try {
    const schemaBefore = writer.db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()
    const a = writer.start(jobA)
    writer.save(a, "fact", makeFact({ value: "initial_shared_fact" }))

    expect(viewer.library("initial_shared_fact").map(r => r.id)).toEqual(["fact-1"])
    expect(writer2.library("initial_shared_fact").map(r => r.id)).toEqual(["fact-1"])

    // Append from second connection; both read-only viewer and first writer observe it on next query.
    const b = writer2.start(jobB)
    writer2.save(b, "link", {
      from: { target_stable_key: jobB.symbol },
      to: { entity_locator: jobA.symbol },
      role: "uses",
      why: "cross_conn_link_evidence",
      kind: "code",
      locator: "src/Player/Mario.cpp:88",
    })
    expect(viewer.library("cross_conn_link_evidence").map(r => r.id)).toEqual(["link-1"])
    expect(writer.library("cross_conn_link_evidence").map(r => r.id)).toEqual(["link-1"])

    // Clear from writer2; read-only viewer removes the cleared fact immediately on incremental refresh.
    writer2.save(b, "fact", makeFact({ op: "clear", value: "", rationale: "retracted" }))
    expect(viewer.library("initial_shared_fact")).toHaveLength(0)
    expect(viewer.library("").map(r => r.id)).toEqual(["link-1"])

    // Schema stayed completely unchanged and no extra tables/indexes were written.
    const schemaAfter = writer.db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()
    expect(schemaAfter).toEqual(schemaBefore)
  } finally {
    viewer.db.close()
    writer2.db.close()
    writer.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("bounds long entries and large result sets within ~8K chars, preserves usable IDs and discloses truncation", () => {
  const journal = new Journal(":memory:")
  try {
    const a = journal.start(jobA)
    const tA = journal.test(a, "big idea", "big result", "diff", { id: "v1", score: 100, ms: 1, error: null })
    const longObs = "unique_huge_marker " + "x".repeat(15_000)

    journal.save(a, "lesson", {
      test_ids: [tA],
      observation: longObs,
      reusable_when: "when dealing with oversized observations",
    })

    // Single oversized entry is trimmed to budget rather than dropped, keeping id, symbol, origin and evidence.
    const single = journal.library("unique_huge_marker")
    expect(single).toHaveLength(1)
    expect(single[0]!.id).toBe("lesson-1")
    expect(single[0]!.symbol).toBe(jobA.symbol)
    expect(single[0]!.origin).toBe("made in this run")
    expect(single[0]!.test_ids).toEqual([tA])
    expect(single[0]!.truncated).toBe(true)
    expect(JSON.stringify(single).length).toBeLessThanOrEqual(LIBRARY_CHAR_BUDGET)

    // A long entry alongside a normal entry does not starve the normal entry.
    journal.save(a, "fact", makeFact({
      value: "unique_huge_marker short companion fact",
    }))
    const pair = journal.library("unique_huge_marker")
    expect(pair.map(r => r.id)).toEqual(["lesson-1", "fact-1"])
    expect(pair[0]!.truncated).toBe(true)
    expect(pair[1]!.truncated).toBeUndefined()
    expect(JSON.stringify(pair).length).toBeLessThanOrEqual(LIBRARY_CHAR_BUDGET)

    journal.save(a, "lesson", {
      test_ids: [tA],
      observation: "x".repeat(3_000) + " unique_huge_marker near the end",
    })
    const detailed = journal.library("unique_huge_marker")
    expect(detailed[0]!.observation).toContain("unique_huge_marker near the end")
    expect(detailed.length).toBeGreaterThan(1)
    expect(JSON.stringify(detailed).length).toBeLessThanOrEqual(LIBRARY_CHAR_BUDGET)

    // Many matching entries stay within 8K, disclose omitted count and expose usable omitted_ids.
    for (let i = 0; i < 40; i++) {
      journal.save(a, "lesson", {
        test_ids: [tA],
        observation: `bulk_series_entry_${i} ${"detail ".repeat(40)}`,
        reusable_when: `case_${i}`,
      })
    }
    const bulk = journal.library("bulk_series_entry_")
    expect(JSON.stringify(bulk).length).toBeLessThanOrEqual(LIBRARY_CHAR_BUDGET)
    const notice = bulk[bulk.length - 1]!
    expect(notice.id).toBe("library-truncated")
    expect(notice.origin).toBe("made in this run")
    expect(notice.truncated).toBe(true)
    expect(notice.total).toBe(40)
    expect(typeof notice.omitted).toBe("number")
    expect(Number(notice.omitted)).toBeGreaterThan(0)
    const omittedIds = notice.omitted_ids
    expect(Array.isArray(omittedIds)).toBe(true)
    const firstOmittedId = Array.isArray(omittedIds) ? String(omittedIds[0]) : ""
    expect(firstOmittedId).toMatch(/^lesson-\d+$/)

    // Every disclosed omitted ID is directly retrievable via library(id).
    const fetched = journal.library(firstOmittedId)
    expect(fetched.length).toBeGreaterThanOrEqual(1)
    expect(fetched[0]!.id).toBe(firstOmittedId)
    expect(fetched[0]!.origin).toBe("made in this run")

    // An entry with a very large evidence array is trimmed inside the budget while preserving leading evidence.
    journal.save(a, "fact", makeFact({
      subject: { target_stable_key: "huge_evidence_subject" },
      value: "huge_evidence_marker",
      evidence: Array.from({ length: 120 }, (_, i) => ({
        kind: "code",
        locator: `src/System/MarDirector.cpp:${100 + i}`,
        why: `evidence item ${i} confirming register allocation`,
      })),
    }))
    const hugeEvidence = journal.library("huge_evidence_marker")
    expect(hugeEvidence).toHaveLength(1)
    expect(hugeEvidence[0]!.id).toBe("fact-2")
    expect(hugeEvidence[0]!.truncated).toBe(true)
    const ev = hugeEvidence[0]!.evidence
    expect(Array.isArray(ev)).toBe(true)
    expect(Array.isArray(ev) ? ev.length : 0).toBeGreaterThan(0)
    expect(Number(hugeEvidence[0]!.evidence_omitted)).toBeGreaterThan(0)
    expect(JSON.stringify(hugeEvidence).length).toBeLessThanOrEqual(LIBRARY_CHAR_BUDGET)
  } finally {
    journal.db.close()
  }
})

test("finds old and new records across groups of 32 without losing fields", () => {
  const journal = new Journal(":memory:")
  try {
    const a = journal.start(jobA)
    const tA = journal.test(a, "idea", "expect", "diff", { id: "v1", score: 100, ms: 1, error: null })

    for (let i = 1; i <= 300; i++) {
      journal.save(a, "lesson", {
        test_ids: [tA],
        observation: `cache_pressure_item_${String(i).padStart(3, "0")}`,
        reusable_when: `rule_${i}`,
      })
    }

    const oldest = journal.library("cache_pressure_item_001")
    expect(oldest).toHaveLength(1)
    expect(oldest[0]!.id).toBe("lesson-1")
    expect(oldest[0]!.observation).toBe("cache_pressure_item_001")
    expect(oldest[0]!.test_ids).toEqual([tA])
    for (const n of [31, 32, 33, 256, 300]) {
      const result = journal.library(`cache_pressure_item_${String(n).padStart(3, "0")}`)
      expect(result.map(r => r.id)).toEqual([`lesson-${n}`])
    }
    expect(oldest[0]!.origin).toBe("made in this run")
  } finally {
    journal.db.close()
  }
})
