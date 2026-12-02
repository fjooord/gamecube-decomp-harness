import {
  type BulletListNode,
  type ContextUsageNode,
  type ListItemNode,
  type OrderedListNode,
  type ParagraphNode,
  type PromptBlockNode,
  type PromptInline,
  type SectionNode,
} from "@codecaine-ai/prompt-kit";
import { Schema } from "effect"

export { definePrompt, renderXmlMarkdown } from "@codecaine-ai/prompt-kit";

// InlineInput stays a TypeScript type: it uses the imported type PromptInline.
type InlineInput = PromptInline | PromptInline[];
// BlockInput stays a TypeScript type: it uses the imported type PromptBlockNode.
type BlockInput = PromptBlockNode | string;

// ListItemInput stays a TypeScript type: it uses the imported type ListItemNode.
export type ListItemInput = string | ListItemNode;

export const ListItemOptions = Schema.Struct({
  id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  metadata: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type ListItemOptions = typeof ListItemOptions.Type

export const ListOptions = Schema.Struct({
  id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  metadata: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type ListOptions = typeof ListOptions.Type

export const OrderedListOptions = Schema.Struct({
  ...ListOptions.fields,
  start: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type OrderedListOptions = typeof OrderedListOptions.Type

// SectionOptions stays a TypeScript type: it uses `SectionNode["attrs"]`, which has no exact Schema.
export interface SectionOptions {
  id?: string;
  title?: string;
  attrs?: SectionNode["attrs"];
  metadata?: Record<string, unknown>;
}

// UsesContextOptions stays a TypeScript type: it uses BlockInput, which stays a TypeScript type.
export interface UsesContextOptions {
  id?: string;
  tag?: string;
  instructions?: readonly string[] | readonly BlockInput[];
  metadata?: Record<string, unknown>;
}

/** The optional id and metadata of a node, without a key for an absent value. */
function nodeKeys(options: { id?: string; metadata?: Record<string, unknown> }): { id?: string; metadata?: Record<string, unknown> } {
  return {
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
  };
}

function inline(input: InlineInput | undefined): PromptInline[] {
  if (input === undefined) return [];
  return Array.isArray(input) ? input : [input];
}

function paragraph(content: InlineInput): ParagraphNode {
  return {
    type: "paragraph",
    content: inline(content),
  };
}

function blocks(inputs: readonly BlockInput[] = []): PromptBlockNode[] {
  return inputs.map((input) => (typeof input === "string" ? paragraph(input) : input));
}

export function item(
  content: InlineInput,
  children: readonly BlockInput[] = [],
  options: ListItemOptions = {},
): ListItemNode {
  return {
    type: "listItem",
    ...nodeKeys(options),
    content: inline(content),
    children: blocks(children),
  };
}

function normalizeListItem(input: ListItemInput): ListItemNode {
  return typeof input === "string" ? item(input) : input;
}

export function bulletList(
  items: readonly ListItemInput[],
  options: ListOptions = {},
): BulletListNode {
  return {
    type: "bulletList",
    ...nodeKeys(options),
    items: items.map(normalizeListItem),
  };
}

export function orderedList(
  items: readonly ListItemInput[],
  options: OrderedListOptions = {},
): OrderedListNode {
  return {
    type: "orderedList",
    ...nodeKeys(options),
    ...(options.start === undefined ? {} : { start: options.start }),
    items: items.map(normalizeListItem),
  };
}

export function section(
  tag: string,
  children: readonly BlockInput[] = [],
  options: SectionOptions = {},
): SectionNode {
  return {
    type: "section",
    ...nodeKeys(options),
    tag,
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.attrs === undefined ? {} : { attrs: options.attrs }),
    children: blocks(children),
  };
}

export function usesContext(
  contextId: string,
  options: UsesContextOptions = {},
): ContextUsageNode {
  const instructions = options.instructions ?? [];
  const instructionNodes =
    instructions.length > 0 && instructions.every((entry) => typeof entry === "string")
      ? [bulletList(instructions as readonly string[])]
      : blocks(instructions as readonly BlockInput[]);

  return {
    type: "contextUsage",
    ...nodeKeys(options),
    contextId,
    ...(options.tag === undefined ? {} : { tag: options.tag }),
    instructions: instructionNodes,
  };
}
