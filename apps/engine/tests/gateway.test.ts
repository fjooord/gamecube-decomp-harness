import { expect, test } from "bun:test"
import { fauxAssistantMessage, InMemoryCredentialStore, InMemoryModelsStore } from "#pi/model"
import { ModelRuntime } from "#pi/session"
import { dirname } from "node:path"
import manifest from "../package.json"
import { Effect, Redacted } from "effect"
import { codexPayload, gateway, retryable } from "../model"
import { defaultReviewer, review, reviewerEffort, reviewInput } from "../review"

test("the default Opus reviewer and the Astra override use their measured effort levels", () => {
  expect(defaultReviewer).toBe("claude-opus-5-6")
  expect(reviewerEffort(defaultReviewer)).toBe("medium")
  expect(reviewerEffort("gpt-6.3-astra")).toBe("low")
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

test("the engine session and its scripted provider load one physical Pi model SDK", () => {
  const session = Bun.resolveSync("#pi/session", import.meta.dir)
  const dependency = Bun.resolveSync(manifest.imports["#pi/model"], dirname(session))
  expect(Bun.resolveSync("#pi/model", import.meta.dir)).toEqual(dependency)
})

test("Pi prepares a Codex Responses request offline with the selected thinking level", async () => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false })
  const config = { model: "gpt-6.3-astra", contextWindow: 272000, thinking: "high" as const }
  const { model } = await gateway(runtime, config, Redacted.make("test-only"))
  const reasoning = { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "synthetic" }
  const assistant = fauxAssistantMessage([{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) }])
  let sent: Request | undefined
  const response = runtime.streamSimple(model, { messages: [
    { role: "system", content: "Match.", timestamp: 1 },
    { role: "user", content: "Work.", timestamp: 2 },
    { ...assistant, provider: model.provider, api: model.api, model: model.id },
    { role: "user", content: "Write up.", timestamp: 3 }
  ] }, {
    reasoning: "high", onPayload: codexPayload, maxRetries: 0,
    fetch: Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      sent = new Request(url, init)
      return Response.json({ error: { message: "Test offline" } }, { status: 400 })
    }, { preconnect() {} })
  })
  const result = await response.result()
  expect(result.errorMessage).toContain("Test offline")
  expect(sent?.url).toEndWith("/backend-api/codex/responses")
  expect(sent?.headers.get("authorization")).toEqual("Bearer test-only")
  const body = await sent?.json()
  expect(body).toMatchObject({
    model: config.model, store: false, stream: true, instructions: "Match.",
    reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"]
  })
  expect(body.max_output_tokens).toBeUndefined()
  expect(body.input[0].role).toBe("user")
  expect(body.input[1]).toEqual(reasoning)
  expect(body.input[2].role).toBe("user")
})
