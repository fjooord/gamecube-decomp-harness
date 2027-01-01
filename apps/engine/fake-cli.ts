// Scripted child process. Only MCP knows how to reach the sandbox. Persist
// the cursor and returned IDs so a fresh process must really resume.
import { join } from "node:path"
import { homedir } from "node:os"
import type { Script } from "./fake"

const file = (name: string) => join(homedir(), name + ".json")
const { script, url }: { script: Script; url: string } = await Bun.file(file("script")).json()
const saved = Bun.file(file("session"))
const state: { id: string; next: number; tests: string[]; ids: Record<string, string> } =
  await saved.exists() ? await saved.json() : { id: crypto.randomUUID(), next: 0, tests: [], ids: {} }
const prompt = await Bun.stdin.text()
if (state.next && (Bun.argv[2] !== "resume" || Bun.argv[3] !== state.id)) throw new Error("Expected resume")
// A separate write-up session knows the tests only from its job record.
if (!state.next && prompt.includes("Job record: ")) state.tests = prompt.match(/\bt-[0-9a-f-]{36}\b/g) ?? []
const emit = (event: object) => console.log(JSON.stringify(event))
emit({ type: "thread.started", thread_id: state.id })
const request = async (method: string, params = {}) => {
  const res = await fetch(url + "/mcp", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
  if (!res.ok) throw new Error("MCP request failed")
  return (await res.json()).result
}
await request("initialize", { protocolVersion: "2025-06-18" })
const list = await request("tools/list")
const reply = (content: object[]) => emit({ type: "script.reply",
  message: { content, responseId: "script_" + state.next, rawStopReason: "completed", usage: { input: 1200, output: 10, cacheRead: 50, cacheWrite: 0 } } })

while (state.next < script.length) {
  const step = script[state.next++]
  await Bun.write(saved, JSON.stringify(state))
  if ("kill" in step) process.kill(process.pid, "SIGKILL")
  else if ("waitMs" in step) await Bun.sleep(step.waitMs)
  else if ("error" in step) {
    emit({ type: "turn.failed", error: { message: step.error } })
    process.exitCode = 1
    break
  } else if ("text" in step) {
    reply(step.text ? [{ type: "text", text: step.text }] : [])
    emit({ type: "item.completed", item: { type: "agent_message", text: step.text } })
    break
  } else {
    const { name } = step
    if (!list.tools.some((t: { name: string }) => t.name === name)) throw new Error("Unknown tool")
    const args = JSON.parse(JSON.stringify(step.args), (_, v) =>
      v === "$tests" ? state.tests : typeof v === "string" && v.startsWith("$") ? state.ids[v.slice(1)] ?? v : v)
    reply([{ type: "toolCall", id: "call_" + state.next, name, arguments: args }])
    const result = await request("tools/call", { name, arguments: args })
    if (result.isError) throw new Error("MCP tool failed")
    const text = result.content[0].text
    if (name === "test_variants" && text.startsWith("{")) {
      for (const { id, variant } of JSON.parse(text).results) {
        state.tests.push(id)
        state.ids[variant] = id
      }
      await Bun.write(saved, JSON.stringify(state))
    }
    if (name === "save_lesson" && (!prompt.includes("Coding is over") || !text.includes("applied")))
      throw new Error("Expected write-up with saved test IDs")
    if (name === "finish" && text.startsWith("{")) {
      const result = JSON.parse(text)
      if (["nothing", "passed", "clue"].includes(result.status) &&
          (args.out_of_ideas || !/continue|run why|Stop here unless/.test(result.message ?? ""))) break
    }
  }
}
if (!process.exitCode) emit({ type: "turn.completed" })
