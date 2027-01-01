import { Redacted } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { retryable, retryDelay } from "./model"

export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number }
export type Block = { type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: unknown }
export type Reply = {
  usage: Usage; content: Block[]; responseId?: string; rawStopReason?: string; reasoning?: number
}
export type Upstream = (path: string, headers: Headers, body: string, signal: AbortSignal) => Promise<Response>
export type Retry = (attempt: number, ms: number) => void

export async function gateway(): Promise<Upstream> {
  const key = Redacted.make((await Bun.file(join(homedir(), ".config/token-gateway/mini-key")).text()).trim())
  if (!Redacted.value(key)) throw new Error("Invalid request: empty gateway credential")
  return (path, headers, body, signal) => {
    const codex = path.startsWith("/backend-api/")
    headers.set(codex ? "authorization" : "x-api-key", (codex ? "Bearer " : "") + Redacted.value(key))
    return fetch("http://100.104.171.122:8793" + path, { method: "POST", headers, body, signal, redirect: "error" })
  }
}

export async function backoff(attempt: number, signal: AbortSignal, retry: Retry) {
  const ms = retryDelay(attempt)
  retry(attempt, ms)
  await sleep(ms, undefined, { signal })
}

export const emptyUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })

// Decode one complete response, before the CLI can act on any tool call.
// A missing terminator is a transport failure, even after a tool's arguments.
function readStream(stream: string, codex: boolean, names: string[]): Reply | undefined {
  const content: Block[] = []
  const usage = emptyUsage()
  const args = new Map<number, string>()
  let responseId: string | undefined, rawStopReason: string | undefined
  for (const line of stream.split(/\r?\n/)) {
    if (!line.startsWith("data:") || line === "data: [DONE]") continue
    const e = JSON.parse(line.slice(5))
    if (e.type === "error" || e.type === "response.failed")
      throw new Error(JSON.stringify(e.error ?? e.response?.error))
    if (codex) {
      if (e.type === "response.output_item.added" || e.type === "response.output_item.done") {
        const item = e.item
        if (item.type === "function_call") {
          if (item.namespace !== "mcp__engine" || !names.includes(item.name)) throw new Error("Forbidden tool")
        } else if (item.type !== "message" && item.type !== "reasoning") throw new Error("Forbidden tool")
        if (e.type !== "response.output_item.done") continue
        if (item.type === "message") {
          for (const b of item.content) if (b.type === "output_text") content.push({ type: "text", text: b.text })
        } else if (item.type === "function_call") {
          content.push({ type: "toolCall", name: item.name, id: item.call_id, arguments: JSON.parse(item.arguments) })
        }
      }
      if (e.type === "response.completed") {
        const u = e.response.usage
        usage.cacheRead = u.input_tokens_details?.cached_tokens ?? 0
        usage.input = u.input_tokens - usage.cacheRead
        usage.output = u.output_tokens
        return { content, usage, responseId: e.response.id, rawStopReason: e.response.status,
          reasoning: u.output_tokens_details?.reasoning_tokens }
      }
    } else {
      if (e.type === "message_start") responseId = e.message.id
      if (e.type === "message_delta") rawStopReason = e.delta.stop_reason
      const u = e.message?.usage ?? e.usage
      if (u) {
        usage.input = u.input_tokens ?? usage.input
        usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead
        usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite
        usage.output = u.output_tokens ?? usage.output
      }
      if (e.type === "content_block_start") {
        const b = e.content_block
        if (b.type === "text") content.push({ type: "text", text: b.text })
        if (b.type === "tool_use") {
          const name = b.name.replace(/^mcp__engine__/, "")
          if (b.name !== "mcp__engine__" + name || !names.includes(name)) throw new Error("Forbidden tool")
          content.push({ type: "toolCall", id: b.id, name, arguments: b.input })
        }
      }
      const last = content.at(-1)
      if (e.delta?.type === "text_delta" && last?.type === "text") last.text += e.delta.text
      if (e.delta?.type === "input_json_delta") args.set(e.index, (args.get(e.index) ?? "") + e.delta.partial_json)
      if (e.type === "content_block_stop" && last?.type === "toolCall" && args.get(e.index))
        last.arguments = JSON.parse(args.get(e.index)!)
      if (e.type === "message_stop") return { content, usage, ...(responseId && { responseId }), ...(rawStopReason && { rawStopReason }) }
    }
  }
}

export interface ModelOptions {
  model: string
  prompt: string
  names: string[]
  idleMs?: number
  send: Upstream
  retry: Retry
  reply: (reply: Reply) => void
}

export async function forward(options: ModelOptions, req: Request, signal: AbortSignal) {
  const { model, prompt, names, send, retry, reply } = options
  const codex = model.startsWith("gpt-")
  const path = codex ? "/backend-api/codex/responses" : "/v1/messages"
  const bad = () => new Response(null, { status: 400 })
  const payload = await req.json()
  if (payload.model !== model || !payload.stream) return bad()
  // Keep workers, reviewers and resumed turns on normal service even if
  // a CLI supplies an accelerated tier. Reasoning effort is independent.
  delete payload.service_tier
  delete payload.speed
  // Codex also injects machine-wide developer instructions and local environment
  // data in a clean home. Send only our system text and direct engine tools.
  if (codex) {
    payload.instructions = prompt
    payload.input = payload.input.filter((item: { role?: string; content?: { text?: string }[] }) =>
      item.role !== "developer" && !(item.role === "user" && item.content?.[0]?.text?.startsWith("<environment_context>")))
    payload.tools = payload.tools?.filter((t: { name: string }) => t.name === "mcp__engine") ?? []
    payload.parallel_tool_calls = false
  }
  const offered: string[] = codex ? payload.tools.flatMap((t: { tools: { name: string }[] }) => t.tools.map(f => f.name))
    : (payload.tools ?? []).map((t: { name: string }) => t.name.startsWith("mcp__engine__") ? t.name.slice("mcp__engine__".length) : "")
  if (offered.length !== names.length || !names.every(name => offered.includes(name))) return bad()
  const body = JSON.stringify(payload)
  const headers = new Headers(req.headers)
  for (const name of ["authorization", "x-api-key", "host", "connection", "content-length", "accept-encoding"]) headers.delete(name)
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    let complete: { stream: string; message: Reply } | undefined
    // Cover both waiting for headers and a body that never ends. Reset on
    // every chunk so a long, active response has no total-duration limit.
    const idle = new AbortController()
    const active = AbortSignal.any([signal, idle.signal])
    const watchdog = setTimeout(() => idle.abort(), options.idleMs ?? 180000)
    try {
      const response = await send(path + new URL(req.url).search, new Headers(headers), body, active)
      if (!response.ok || active.aborted) {
        await response.body?.cancel()
        active.throwIfAborted()
        if (!retryable(String(response.status))) return bad()
      } else {
        const reader = response.body?.getReader()
        const cancel = () => { void reader?.cancel().catch(() => {}) }
        active.addEventListener("abort", cancel, { once: true })
        const decoder = new TextDecoder()
        let stream = ""
        try {
          while (reader) {
            watchdog.refresh()
            const chunk = await reader.read()
            if (chunk.done) break
            stream += decoder.decode(chunk.value, { stream: true })
          }
          stream += decoder.decode()
          active.throwIfAborted()
        } finally {
          active.removeEventListener("abort", cancel)
          reader?.releaseLock()
        }
        const message = readStream(stream, codex, names)
        if (message) complete = { stream, message }
      }
    } catch (e) {
      signal.throwIfAborted()
      if (!idle.signal.aborted && !retryable(String(e))) return bad()
    } finally {
      clearTimeout(watchdog)
    }
    if (complete) {
      signal.throwIfAborted()
      reply(complete.message)
      return new Response(complete.stream, { headers: { "content-type": "text/event-stream" } })
    }
    await backoff(attempt, signal, retry)
  }
}
