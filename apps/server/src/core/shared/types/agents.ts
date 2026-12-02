import { Schema } from "effect"

const AgentRole = Schema.Literals(["worker", "pr-reviewer", "pr-splitter", "librarian", "summarizer", "reconcile", "qa-repair"])
type AgentRole = typeof AgentRole.Type
export const RuntimeAgentRole = AgentRole
export type RuntimeAgentRole = typeof RuntimeAgentRole.Type

export const PiPromptKernelContextInput = Schema.Struct({
  loaderKind: Schema.mutableKey(Schema.String),
  inputRef: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  content: Schema.mutableKey(Schema.String)
})
export type PiPromptKernelContextInput = typeof PiPromptKernelContextInput.Type

const PiPromptKernelContext = Schema.Struct({
  turnPrompt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  inputs: Schema.mutableKey(Schema.mutable(Schema.Array(PiPromptKernelContextInput))),
  renderedContext: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type PiPromptKernelContext = typeof PiPromptKernelContext.Type

export const PiPromptBundle = Schema.Struct({
  systemPrompt: Schema.mutableKey(Schema.String),
  userPrompt: Schema.mutableKey(Schema.String),
  systemTemplatePath: Schema.mutableKey(Schema.String),
  userTemplatePath: Schema.mutableKey(Schema.String),
  kernelContext: Schema.mutableKey(Schema.optionalKey(PiPromptKernelContext))
})
export type PiPromptBundle = typeof PiPromptBundle.Type
