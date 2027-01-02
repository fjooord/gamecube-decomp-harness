import { expect, test } from "bun:test"
import { binaryBase, binaryPrompt, binarySchema, decodeBinary } from "../stack-eval/binary"
import { reviewPrompt } from "../review"
import { agentPrompts } from "../view/server"

test("source decisions are strict booleans and an invalid reading is an execution error", () => {
  const why = "The calculation names a unit."
  for (const accept of [true, false]) {
    const vote = { accept, why }
    expect(decodeBinary(JSON.stringify(vote))).toEqual(vote)
  }
  for (const vote of [{ accept: "false", why }, { accept: "review", why }, { accept: null, why },
    { accept: false, why: " " }, { accept: true, why, verdict: "natural" }, { why }])
    expect(() => decodeBinary(JSON.stringify(vote))).toThrow()
  const schema = JSON.parse(binarySchema)
  expect(schema.properties.accept).toEqual({ type: "boolean" })
  expect(schema.additionalProperties).toBe(false)
})

test("binary source advice cannot replace the unattended prompt or its preview", () => {
  expect(binaryBase).not.toEqual(binaryPrompt)
  for (const prompt of [binaryBase, binaryPrompt]) {
    expect(prompt).not.toBe(reviewPrompt)
    expect(agentPrompts()[2]).not.toContain(prompt)
  }
  expect(agentPrompts()[2]).toContain(reviewPrompt)
})
