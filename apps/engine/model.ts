export const efforts = ["low", "medium", "high", "xhigh", "max"] as const
export type Effort = typeof efforts[number]

export type ModelConfig = {
  model: string
  thinking: Effort
  contextWindow: number
}

export const contextFor = (model: string) => model === "claude-opus-5-6" ? 1_000_000 : 272_000

// A cut stream has no response to act on. Only a permanent request error or a
// deliberate abort should stop retries. Both clients use the same rule.
export function retryable(message: string) {
  const request = /\b(?:400|401|403|404|413|422)\b|bad request|invalid[_ ]request|unauthorized|forbidden|invalid api key|authentication[_ ]error|permission[_ ]error/i
  const context = /context[_ ](?:length|window).{0,30}(?:exceed|too long|limit)|(?:context|prompt|input) (?:is )?too long|too many input tokens/i
  return !request.test(message) && !context.test(message) && !/\babort(?:ed|error)?\b/i.test(message)
}

// Keep exponential backoff, but spread workers across the last quarter
// of each interval so an outage does not synchronize the whole queue.
export function retryDelay(attempt: number) {
  const ceiling = Math.min(30000, 1000 * 2 ** (attempt - 1))
  return Math.round(ceiling * (0.75 + Math.random() * 0.25))
}
