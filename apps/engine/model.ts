export type ModelConfig = {
  model: string
  thinking: "low" | "medium" | "high" | "xhigh"
  contextWindow: number
}

// A cut stream has no response to act on. Only a permanent request error or a
// deliberate abort should stop retries. Both clients use the same rule.
export function retryable(message: string) {
  const request = /\b(?:400|401|403|404|413|422)\b|bad request|invalid[_ ]request|unauthorized|forbidden|invalid api key|authentication[_ ]error|permission[_ ]error/i
  const context = /context[_ ](?:length|window).{0,30}(?:exceed|too long|limit)|(?:context|prompt|input) (?:is )?too long|too many input tokens/i
  return !request.test(message) && !context.test(message) && !/\babort(?:ed|error)?\b/i.test(message)
}
