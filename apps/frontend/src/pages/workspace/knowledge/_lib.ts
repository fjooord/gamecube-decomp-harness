/** The Schemas and text helpers the knowledge browser's components share. */
import type { Html } from "@effect/ui/html";
import { Schema } from "effect";
import type { KnowledgeEvidence, KnowledgeRecordResponse, KnowledgeUnitTargets, SubjectIdentity } from "./api";
import type { SourceFile, SourceFileView, SourceManifest } from "./browser-model";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Server data the browser shows, kept by identity. */
export const SubjectValue = Schema.declare((value: unknown): value is SubjectIdentity => isRecord(value) && typeof value.subjectKind === "string", { identifier: "SubjectIdentity" });
export const SourceFileValue = Schema.declare((value: unknown): value is SourceFile => isRecord(value) && typeof value.path === "string", { identifier: "SourceFile" });
export const SourceManifestValue = Schema.declare((value: unknown): value is SourceManifest => isRecord(value) && Array.isArray(value.files), { identifier: "SourceManifest" });
export const SourceFileViewValue = Schema.declare((value: unknown): value is SourceFileView => isRecord(value) && typeof value.path === "string", { identifier: "SourceFileView" });
export const UnitTargetsValue = Schema.declare((value: unknown): value is KnowledgeUnitTargets => isRecord(value) && Array.isArray(value.targets), { identifier: "KnowledgeUnitTargets" });
export const RecordValue = Schema.declare((value: unknown): value is KnowledgeRecordResponse => isRecord(value) && isRecord(value.subject), { identifier: "KnowledgeRecordResponse" });
export const EvidenceValue = Schema.declare((value: unknown): value is KnowledgeEvidence => isRecord(value) && typeof value.locator === "string", { identifier: "KnowledgeEvidence" });
/** Proposed names by canonical key, with their confidence. */
export const AliasesValue = Schema.Record(Schema.String, Schema.String);

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const pretty = (text: string): string => text.replaceAll("_", " ");
export const number = (n: number): string => n.toLocaleString();
export const date = (s: string): string => new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
/** The key an alias is filed under: a target's stable key or an entity's locator. */
export const aliasKey = (subject: SubjectIdentity): string => (subject.subjectKind === "target" ? subject.stableKey : subject.locator);

/** A status line, or an alert for an error. */
export const Notice = <M>(h: Html.H<M>, text: string, error = false) =>
  h.div.class(`kb-notice ${error ? "is-error" : ""}`).attr("role", error ? "alert" : "status").children(text);
