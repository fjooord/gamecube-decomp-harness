import { conversation, version } from "./agent"
import { inspectionTools, type AgentHost, type Tool } from "./mcp"
import { contextFor } from "./model"
import type { Reviewer } from "./review"

const schema = JSON.stringify({
  // Codex requires every key in a strict schema. Null preserves the
  // optional fields for a judge that gives only a verdict and a reason.
  type: "object", additionalProperties: false, required: ["verdict", "lines", "why", "class", "evidence", "hint"],
  properties: {
    verdict: { type: "string", enum: ["natural", "nudge", "unsure"] },
    lines: { type: "array", items: { type: "string" } }, why: { type: "string" },
    class: { type: ["string", "null"], enum: ["supported", "plausible", "trick", null] },
    evidence: { type: ["string", "null"] }, hint: { type: ["string", "null"] }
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
