import { conversation, version } from "./agent"
import { inspectionTools, type AgentHost, type Tool } from "./mcp"
import { contextFor } from "./model"
import type { Reviewer } from "./review"

const schema = JSON.stringify({
  type: "object", additionalProperties: false, required: ["verdict", "lines", "why"],
  properties: {
    verdict: { type: "string", enum: ["natural", "nudge", "unsure"] },
    lines: { type: "array", items: { type: "string" } }, why: { type: "string" }
  }
})

type Options = {
  model: string; effort: "low" | "medium" | "high" | "xhigh"; prompt: string; host: AgentHost["Service"]
  tools: () => Tool[]; retry: (attempt: number, ms: number) => void; reply: () => void
}

export const cliReviewer = (options: Options): Reviewer => async (input, signal) => {
  const { model, effort, host, prompt, retry } = options
  const cli = await version(model)
  const session = await conversation(host, { model, thinking: effort, prompt, schema, contextWindow: contextFor(model) })
  try {
    const { text, calls, usage } = await session.turn(JSON.stringify(input), {
      tools: inspectionTools(options.tools()), retry, reply: options.reply, maxCalls: 20
    }, signal)
    return { text, usage, model, version: cli, effort, calls }
  } finally {
    await session.close()
  }
}
