import { expect, test } from "bun:test"
import { Effect } from "effect"
import { forward } from "../gateway"
import { contextFor, retryable, retryDelay } from "../model"
import { defaultReviewer, review, reviewerEffort, reviewInput } from "../review"

test("Opus and Astra use their own context limits and use Opus high for review", () => {
  expect(contextFor("claude-opus-5-6")).toBe(1_000_000)
  expect(contextFor("gpt-6.3-astra")).toBe(272_000)
  expect(defaultReviewer).toBe("claude-opus-5-6")
  expect(reviewerEffort(defaultReviewer)).toBe("high")
  expect(reviewerEffort("gpt-6.3-astra")).toBe("high")
})

test("the judge can classify a verdict and cannot pair a trick with natural", async () => {
  const input = reviewInput({ symbol: "a", source: "file", unit: "unit" }, "patch", "claim", "old", "new")
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
  for (const value of ["supported", "plausible", "trick"]) {
    const verdict = value === "trick" ? "nudge" : "natural"
    const expected = { class: value, evidence: "Line 3", verdict, why: "Read the field", lines: ["x"], ...(value === "trick" && { hint: "Use the getter" }) }
    let n = 0
    const result = await Effect.runPromise(review(input, async () => ({ usage, text: JSON.stringify(
      ++n === 1 && value === "trick" ? { ...expected, hint: null, verdict: "natural" } : expected)
    }), () => {}))
    expect(result).toMatchObject(expected)
    expect(n).toBe(value === "trick" ? 2 : 1)
  }
})

test("both models retry transport failures but stop on invalid requests and aborts", async () => {
  for (const message of ["400 Bad Request", "invalid_request_error", "context_length_exceeded",
    "The prompt is too long", "AbortError", "403 Forbidden"]) expect(retryable(message)).toBe(false)
  for (const message of ["429 Too many requests", "stream closed", "fetch failed", "503"]) expect(retryable(message)).toBe(true)
  const input = reviewInput({ symbol: "a", source: "file", unit: "unit" }, "patch", "claim", "old", "new")
  const retries: number[] = []
  const result = await Effect.runPromise(Effect.exit(review(input, async () => {
    throw new Error("400 Bad Request")
  }, n => retries.push(n))))
  expect(result._tag).toBe("Failure")
  expect(retries).toBeEmpty()
})

test("review context selects the requested class even when the first hunk changes a helper", () => {
  const source = "void A::control()\n{\n}\n" + "\n".repeat(80) + "void B::control()\n{\n\tmove();\n}\n"
  const input = reviewInput({ symbol: "control__1BFv", source: "b.cpp", unit: "b" }, "@@ -1 +1 @@",
    "claim", source, source.replace("move()", "turn()"))
  expect(input.before).toContain("move()")
  expect(input.after).toContain("turn()")
  expect(input.after).not.toContain("A::control()")
})

test("a partial stream with a tool call is discarded and retried with identical input", async () => {
  const attempts: number[] = []
  const requests: string[] = []
  const replies: unknown[] = []
  const call = { type: "function_call", namespace: "mcp__engine", name: "read", call_id: "a", arguments: "{}" }
  const item = `data: ${JSON.stringify({ type: "response.output_item.done", item: call })}\n\n`
  const end = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":150,"input_tokens_details":{"cached_tokens":120},"output_tokens":8}}}\n\n'
  const req = new Request("http://localhost/abc", { method: "POST", body: JSON.stringify({
    model: "gpt-test", stream: true, service_tier: "priority", reasoning: { effort: "medium" },
    input: [{ role: "developer", content: "host" }],
    tools: [{ name: "exec" }, { name: "mcp__engine", tools: [{ name: "read" }] }]
  }) })
  await forward({ model: "gpt-test", prompt: "Test.", names: ["read"], reply: m => replies.push(m),
    retry: attempt => attempts.push(attempt), send: async (_, __, body) => {
      requests.push(body)
      return new Response(requests.length === 1 ? item : item + end)
    } }, req, new AbortController().signal)
  expect(requests).toHaveLength(2)
  expect(requests[0]).toBe(requests[1])
  expect(JSON.parse(requests[0])).not.toHaveProperty("service_tier")
  expect(JSON.parse(requests[0])).toMatchObject({ reasoning: { effort: "medium" }, instructions: "Test.", input: [], tools: [{ name: "mcp__engine" }] })
  expect(attempts).toEqual([1])
  expect(replies).toEqual([{ usage: { input: 30, cacheRead: 120, output: 8, cacheWrite: 0 },
    content: [{ type: "toolCall", name: "read", id: "a", arguments: {} }] }])
})

test("a 429 and an outage pause new work until the same request succeeds", async () => {
  const attempts: number[] = []
  const bodies = new Set<string>()
  const replies: unknown[] = []
  const req = new Request("http://localhost/abc", { method: "POST", body: JSON.stringify({
    model: "claude-test", stream: true, speed: "fast", tools: [{ name: "mcp__engine__read" }]
  }) })
  const result = await forward({ model: "claude-test", prompt: "Test.", names: ["read"], reply: m => replies.push(m),
    retry: n => attempts.push(n), send: async (_, __, body) => {
      bodies.add(body)
      if (!attempts.length) return new Response(null, { status: 429 })
      if (attempts.length === 1) return new Response(null, { status: 503 })
      return new Response([
        'data: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":2,"cache_creation_input_tokens":10,"cache_read_input_tokens":55}}}',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        'data: {"type":"message_stop"}'
      ].join("\n\n"))
    } }, req, new AbortController().signal)
  expect(result.ok).toBe(true)
  expect(attempts).toEqual([1, 2])
  expect(bodies.size).toBe(1)
  expect(JSON.parse([...bodies][0])).not.toHaveProperty("speed")
  expect(replies).toEqual([{ content: [], responseId: "m", rawStopReason: "end_turn",
    usage: { input: 2, output: 4, cacheRead: 55, cacheWrite: 10 } }])
}, 8000)

test("a native tool request never reaches either CLI", async () => {
  for (const model of ["gpt-test", "claude-test"]) {
    const req = new Request("http://localhost/abc", { method: "POST",
      body: JSON.stringify({ model, input: [], tools: [], stream: true }) })
    const item = model.startsWith("gpt") ?
      { type: "response.output_item.done", item: { type: "custom_tool_call", name: "exec", namespace: "functions" } } :
      { type: "content_block_start", content_block: { type: "tool_use", name: "WebFetch" } }
    const result = await forward({ model, prompt: "Test.", names: [], reply: () => { throw new Error("unexpected reply") },
      retry: () => { throw new Error("unexpected retry") }, send: async () => new Response("data: " + JSON.stringify(item))
    }, req, new AbortController().signal)
    expect(result.status).toBe(400)
  }
})

test.each(["headers", "body"])("a stall at the %s is cancelled before the queue pause and retry", async stage => {
  let attempts = 0, cancelled = false
  const log: string[] = []
  const abort = new AbortController()
  const req = new Request("http://localhost/test", { method: "POST",
    body: JSON.stringify({ model: "gpt-test", input: [], tools: [], stream: true }) })
  let release = () => {}
  const stalled = new ReadableStream<Uint8Array>({
    start(c) { release = () => c.close(); c.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n')) },
    cancel() { cancelled = true }
  })
  const pending = forward({ model: "gpt-test", prompt: "Test.", names: [], idleMs: 60,
    send: async () => {
      if (++attempts === 1) {
        // The response can arrive just after the idle timer has fired.
        if (stage === "headers") await Bun.sleep(100)
        return new Response(stalled)
      }
      return new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n')
    },
    retry: () => log.push(cancelled ? "pause" : "still open"), reply: () => log.push("reply")
  }, req, abort.signal)
  try {
    const result = await Promise.race([pending, Bun.sleep(2200).then(() => null)])
    expect(log).toEqual(["pause", "reply"])
    expect(result?.ok).toBe(true)
    expect(attempts).toBe(2)
  } finally {
    abort.abort()
    if (!cancelled) release()
    await pending.catch(() => {})
  }
})

test("backoff spreads a hundred workers even after reaching the cap", () => {
  const delays = Array.from({ length: 100 }, () => retryDelay(10))
  expect(new Set(delays).size).toBeGreaterThan(50)
  expect(Math.min(...delays)).toBeGreaterThanOrEqual(22500)
  expect(Math.max(...delays)).toBeLessThanOrEqual(30000)
})
