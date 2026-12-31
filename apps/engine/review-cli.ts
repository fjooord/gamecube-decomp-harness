import { conversation, version } from "./agent"
import { inspectionTools, type AgentHost, type Tool } from "./mcp"
import { contextFor } from "./model"
import { inspectionLimit, type Reviewer } from "./review"

export function verdictSchema(ids: readonly string[] = []) {
  const id = { type: "string", enum: ids }
  const frame_parts = { type: "array", items: { anyOf: [
    { type: "object", additionalProperties: false, required: ["id", "fact"], properties: { id, fact: { type: "string", enum: ["none"] } } },
    { type: "object", additionalProperties: false, required: ["id", "fact", "where"], properties: {
      where: { type: "string" }, id, fact: { type: "string" } } }
  ] } }
  const properties = {
    class: { type: "string", enum: ["supported", "plausible", "trick"] }, hint: { type: "string" },
    lines: { type: "array", items: { type: "string" } }, why: { type: "string" },
    ...(ids.length && { frame_parts })
  }
  return JSON.stringify({ type: "object", additionalProperties: false, required: Object.keys(properties), properties })
}

type Options = {
  model: string; effort: "low" | "medium" | "high" | "xhigh"; prompt: string; host: AgentHost["Service"]
  tools: () => Tool[]; retry: (attempt: number, ms: number) => void; reply: () => void
}

// Per attempt. Leave calls for the verdict even after one model request per inspection.
export function inspectionBudget() {
  let used = 0
  return {
    maxCalls: inspectionLimit + 10,
    async execute(tool: Tool, args: unknown, signal: AbortSignal) {
      if (++used > inspectionLimit) return "Inspection limit reached. Return your decision."
      const result = await tool.execute(args, signal)
      return used === 30 ? result + "\nYou have made 30 inspections. Return your decision now." : result
    }
  }
}

export const cliReviewer = (options: Options): Reviewer => async (input, signal) => {
  const { model, effort, host, prompt, retry } = options
  const cli = await version(model)
  const schema = verdictSchema(input.frame_parts?.map(p => p.id))
  const session = await conversation(host, { model, thinking: effort, prompt, schema, contextWindow: contextFor(model) })
  try {
    const { text, calls, usage } = await session.turn(JSON.stringify(input), {
      tools: inspectionTools(options.tools()), retry, reply: options.reply, ...inspectionBudget()
    }, signal)
    return { text, classified: true, usage, model, version: cli, effort, calls }
  } finally {
    await session.close()
  }
}
