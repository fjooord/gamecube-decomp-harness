import { expect, test } from "bun:test"
import { codeGains, countGains, repairParts, repairProof } from "../repair"

const part = (path: string) => `diff --git a/${path} b/${path}
index 12345678..abcdef01 100644
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-before
+after
`
const header = part("libs/include/common.hpp"), body = part("src/target.cpp")
const caller = part("src/first.cpp"), next = part("src/second.cpp")

test("try the shared header alone, then add caller units without the target", () => {
  expect([...repairParts(header + caller + body + next, "src/target.cpp")]).toEqual([
    { patch: header, rest: caller + body + next },
    { patch: header + caller, rest: body + next },
    { patch: header + caller + next, rest: body }
  ])
  expect([...repairParts(body, "src/target.cpp")]).toEqual([])
})

test("require three separate code gains without a single decline", () => {
  const gain = { unit: "a", function: "read", from: 90, to: 95, change: "code" as const, family: null }
  const better = [gain, { ...gain, function: "copy", family: "template" }, { ...gain, function: "other" }]
  const check = { status: "passed" as const, score_before: 90, score_after: 95, patch: header, reasons: [], better, worse: [] }
  expect(repairProof(check)).toEqual(better)
  expect(countGains(codeGains([gain, gain, { ...gain, function: "old", change: undefined }]))).toBe(1)
  for (const last of [{ change: "frame" }, { change: undefined }, { family: "template" }, { function: "read" }, { to: 90 }])
    expect(repairProof({ ...check, better: [...better.slice(0, 2), { ...better[2], ...last }] })).toBeUndefined()
  for (const extra of [{ patch: body }, { status: "rejected" as const }, { score_after: 100 }, { worse: [gain] },
    { falls: [{ ...gain, change: "frame" as const, from: 95, to: 94, bytes: 4 }] }])
    expect(repairProof({ ...check, ...extra })).toBeUndefined()
})
