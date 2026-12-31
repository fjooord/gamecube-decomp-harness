import { conversation, version } from "./agent"
import { inspectionTools, type AgentHost, type Tool } from "./mcp"
import { contextFor } from "./model"
import { inspectionLimit, type Reviewer } from "./review"

export function verdictSchema(ids: readonly string[] = []) {
  const id = { type: "string", enum: ids }
  // A single object shape avoids making a literal "none" the first branch
  // of a union. A missing citation is represented by an empty location.
  const frame_parts = { type: "array", items: {
    type: "object", additionalProperties: false, required: ["id", "fact", "where"],
    properties: { id, fact: { type: "string" }, where: { type: "string" } }
  } }
  const properties = {
    class: { type: "string", enum: ["supported", "plausible", "uncertain", "trick"] }, hint: { type: "string" },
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
  const inspections: { tool: string; target: string }[] = []
  return {
    inspections,
    maxCalls: inspectionLimit + 10,
    async execute(tool: Tool, args: unknown, signal: AbortSignal) {
      if (++used > inspectionLimit) return "Inspection limit reached. Return your decision."
      // Keep destinations, never source contents or search text, in the review.
      const fields = args && typeof args === "object" ? args as Record<string, unknown> : {}
      const target = [fields.path, fields.unit, fields.symbol, fields.section].filter(v => typeof v === "string").join(" ")
      inspections.push({ tool: tool.name, target: target.slice(0, 512) })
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
    const { inspections, ...budget } = inspectionBudget()
    const { text, calls, usage } = await session.turn(JSON.stringify(input), {
      tools: inspectionTools(options.tools()), retry, reply: options.reply, ...budget
    }, signal)
    return { text, classified: true, usage, model, version: cli, effort, calls, inspections }
  } finally {
    await session.close()
  }
}
