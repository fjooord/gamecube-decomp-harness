import { Schema } from "effect"

export const PromptTemplateValues = Schema.Struct({
  AVAILABLE_TOOLS_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  BASELINE_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  CURATOR_CONTEXT_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  CURATOR_OUTPUT_SCHEMA_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  CURRENT_STATE_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  DECOMP_STANDARDS_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  FILES_TO_READ_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PI_TOOLS_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PR_CONTEXT_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PR_CONTEXT_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PR_OUTPUT_SCHEMA_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PR_SPLITTER_CONTEXT_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PR_SPLITTER_OUTPUT_SCHEMA_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  RESOURCES_JSON: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  PRIMARY_SOURCE_PATH: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  TARGET_FILE_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  TARGET_GRAPH_FILE_CARD_XML: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  TARGET_XML: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type PromptTemplateValues = typeof PromptTemplateValues.Type

export function stableJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function renderTemplate(template: string, values: PromptTemplateValues): string {
  return template.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (match, key: keyof PromptTemplateValues) => {
    const value = values[key];
    return typeof value === "string" ? value : match;
  });
}
