import { expect, test } from "bun:test"
import { forward } from "../gateway"

test("a partial stream with a tool call is discarded and retried with identical input", async () => {
  const attempts: number[] = []
  const requests: string[] = []
  const replies: unknown[] = []
  const call = { type: "function_call", namespace: "mcp__engine", name: "read", call_id: "a", arguments: "{}" }
  const item = `data: ${JSON.stringify({ type: "response.output_item.done", item: call })}\n\n`
  const end = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":150,"input_tokens_details":{"cached_tokens":120},"output_tokens":8}}}\n\n'
  const req = new Request("http://localhost/abc", { method: "POST", body: JSON.stringify({
    model: "gpt-test", stream: true, input: [{ role: "developer", content: "host" }],
    tools: [{ name: "exec" }, { name: "mcp__engine", tools: [{ name: "read" }] }]
  }) })
  await forward({ model: "gpt-test", prompt: "Test.", names: ["read"], reply: m => replies.push(m),
    retry: attempt => attempts.push(attempt), send: async (_, __, body) => {
      requests.push(body)
      return new Response(requests.length === 1 ? item : item + end)
    } }, req, new AbortController().signal)
  expect(requests).toHaveLength(2)
  expect(requests[0]).toBe(requests[1])
  expect(JSON.parse(requests[0])).toMatchObject({ instructions: "Test.", input: [], tools: [{ name: "mcp__engine" }] })
  expect(attempts).toEqual([1])
  expect(replies).toEqual([{ usage: { input: 30, cacheRead: 120, output: 8, cacheWrite: 0 },
    content: [{ type: "toolCall", name: "read", id: "a", arguments: {} }] }])
})
