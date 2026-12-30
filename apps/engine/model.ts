import { homedir } from "node:os"
import { InMemoryCredentialStore, InMemoryModelsStore, type ModelThinkingLevel,
  isRetryableAssistantError, retryDelayMs, type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai"
import { ModelRuntime, type AgentSession } from "@earendil-works/pi-coding-agent"
import { Redacted } from "effect"
import { setTimeout as delay } from "node:timers/promises"

export type ModelConfig = {
  model: string
  thinking: ModelThinkingLevel
  contextWindow: number
}

export async function provider(config: ModelConfig, script?: FauxResponseStep[]) {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false
  })
  if (script) {
    const fake = fauxProvider({ models: [{ id: "script", reasoning: true, contextWindow: config.contextWindow }] })
    fake.setResponses(script)
    modelRuntime.registerNativeProvider(fake.provider)
    return { modelRuntime, model: fake.getModel() }
  }
  const key = Redacted.make((await Bun.file(`${homedir()}/.config/token-gateway/mini-key`).text()).trim())
  if (!Redacted.value(key)) throw new Error("The Codex gateway key is empty.")
  return gateway(modelRuntime, config, key)
}

export async function gateway(modelRuntime: ModelRuntime, config: ModelConfig, key: Redacted.Redacted<string>) {
  modelRuntime.registerProvider("codex-lb", {
    baseUrl: "http://100.104.171.122:8793/backend-api/codex", api: "openai-responses",
    models: [{
      id: config.model, name: config.model, reasoning: true, input: ["text"],
      contextWindow: config.contextWindow, maxTokens: 32768,
      compat: { supportsMaxOutputTokens: false, supportsStrictMode: false },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }]
  })
  await modelRuntime.setRuntimeApiKey("codex-lb", Redacted.value(key))
  const model = modelRuntime.getModel("codex-lb", config.model)
  if (!model) throw new Error("Gateway model is missing.")
  return { modelRuntime, model }
}

// The Codex Responses route takes the system prompt as top-level instructions.
export function codexPayload(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("input" in payload) || !Array.isArray(payload.input)) return payload
  const [first, ...input] = payload.input
  if (first?.role !== "developer" && first?.role !== "system") return payload
  return { ...payload, input, instructions: first.content }
}

// Retry the same request before Pi can append a failed response or repeat a tool.
// Pi's providers return terminal errors through the stream, not a rejected promise.
export function retryGateway(session: AgentSession, unavailable: (down: boolean) => void,
  retry: (attempt: number, ms: number) => void, baseDelayMs = 1000) {
  const stream = session.agent.streamFunction
  if (session.model?.provider === "codex-lb") session.agent.onPayload = codexPayload
  session.agent.streamFunction = async (model, context, options) => {
    for (let attempt = 1; ; attempt++) {
      const response = await stream(model, context, { ...options, maxRetries: 0 })
      const message = await response.result()
      const down = isRetryableAssistantError(message) ||
        (message.stopReason === "error" && /\b(429|5\d\d)\b|ECONNREFUSED|connection error|fetch failed/i.test(message.errorMessage ?? ""))
      if (!down || options?.signal?.aborted) {
        unavailable(false)
        return response
      }
      unavailable(true)
      const ms = retryDelayMs({ baseDelayMs, maxAgentDelayMs: 30000 }, attempt)
      retry(attempt, ms)
      try {
        await delay(ms, undefined, { signal: options?.signal })
      } catch {
        return response
      }
    }
  }
}
