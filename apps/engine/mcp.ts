import { Context, Effect, Layer, Schema } from "effect"
import type { TSchema } from "typebox"

export interface Tool {
  name: string
  description: string
  inputSchema: TSchema
  execute: (args: unknown, signal: AbortSignal) => Promise<string>
}

const request = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"), id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.String, params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(request))
const readOnly = new Set(["read", "grep", "glob", "diff", "draft", "why", "impact"])
export const inspectionTools = (tools: Tool[]) => tools.filter(t => readOnly.has(t.name))

type Handler = (req: Request, path: string) => Promise<Response>
type Run = (tool: Tool, args: unknown) => Promise<string>

// Stateless Streamable HTTP. Serialize calls within a job, even if the client
// issues a batch in parallel. Drain the old turn before changing phases.
export function mcp(tools: Tool[], run: Run) {
  let pending = Promise.resolve()
  async function fetch(req: Request) {
    const message = decode(await req.text())
    if (message._tag === "None") return new Response(null, { status: 400 })
    const { id, method, params } = message.value
    if (id === undefined) return new Response(null, { status: 202 })
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result })
    switch (method) {
      case "initialize":
        return reply({ protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} }, serverInfo: { name: "engine", version: "1" } })
      case "ping": return reply({})
      case "tools/list":
        return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
      case "tools/call": {
        const tool = tools.find(t => t.name === params?.name)
        const answer = (text: string, isError = false) => reply({ content: [{ type: "text", text }], isError })
        if (!tool) return answer("This tool is unavailable.", true)
        const result = pending.then(() => run(tool, params?.arguments ?? {}))
        pending = result.then(() => {}, () => {})
        return result.then(text => answer(text), error => answer(String(error), true))
      }
      default: return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })
    }
  }
  return { fetch, drain: () => pending }
}

// One listener per engine. Each conversation gets an unguessable, revocable
// path. Nothing from a request selects a sandbox, file or upstream address.
export function listen() {
  const routes = new Map<string, Handler>()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false, idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url)
      const [, token, ...parts] = url.pathname.split("/")
      const handle = routes.get(token)
      if (!handle || req.headers.has("origin") || req.headers.get("host") !== server.url.host)
        return new Response(null, { status: 404 })
      if (req.method !== "POST") return new Response(null, { status: 405 })
      return handle(req, "/" + parts.join("/"))
    },
    error: () => new Response(null, { status: 500 })
  })
  return {
    register(handle: Handler) {
      const token = crypto.randomUUID()
      routes.set(token, handle)
      return { url: server.url.origin + "/" + token, close: () => routes.delete(token) }
    },
    close: () => server.stop(true)
  }
}

export class AgentHost extends Context.Service<AgentHost, ReturnType<typeof listen>>()("engine/AgentHost") {
  static readonly layer = Layer.effect(AgentHost, Effect.acquireRelease(
    Effect.sync(listen), host => Effect.promise(() => host.close())
  ))
}
