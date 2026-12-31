import { conversation, version } from "./agent"
import { inspectionTools, type AgentHost, type Tool } from "./mcp"
import { contextFor } from "./model"
import type { Reviewer } from "./review"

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

export const cliReviewer = (options: Options): Reviewer => async (input, signal) => {
  const { model, effort, host, prompt, retry } = options
  const cli = await version(model)
  const schema = verdictSchema(input.frame_parts?.map(p => p.id))
  const session = await conversation(host, { model, thinking: effort, prompt, schema, contextWindow: contextFor(model) })
  try {
    let inspections = 0
    const { text, calls, usage } = await session.turn(JSON.stringify(input), {
      tools: inspectionTools(options.tools()), retry, reply: options.reply, maxCalls: 40,
      execute: (tool, args, signal) => ++inspections <= 20
        ? tool.execute(args, signal) : Promise.resolve("Inspection limit reached. Return your decision.")
    }, signal)
    return { text, classified: true, usage, model, version: cli, effort, calls }
  } finally {
    await session.close()
  }
}
