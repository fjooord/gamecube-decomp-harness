/** Bounded file reading views shared by both librarian prompt builders. */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { resolveKnowledgeCheckoutEffect } from "./checkout.js";
import { parseLocator } from "./locator.js";
import { formatSourceView, renderSourceView, sourceViewForTextEffect, sourceViewStartLine, SOURCE_VIEW_MAX_BYTES, type SourceName } from "./source-view.js";
import { fromSync, runSync } from "@server/core/shared/run";
import { Data, Effect, Option, Schema } from "effect"

export const SourceContextFile = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  source: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type SourceContextFile = typeof SourceContextFile.Type

// LibrarianSourceContextOptions stays a TypeScript type: it uses the imported type SourceName.
export interface LibrarianSourceContextOptions {
  game?: { gameId?: string };
  stateDir?: string;
  /** Explicit checkout or prefetched files also support deterministic previews and tests. */
  checkoutRoot?: string;
  sourceFiles?: readonly SourceContextFile[];
  sourceNames?: readonly SourceName[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Use mechanical unit identities and current source spans, never prose or guessed filenames. */
export function librarianSourcePaths(subjects: unknown): Array<{ path: string; symbol?: string }> {
  const entries = Array.isArray(subjects) ? subjects.map(record) : [];
  const units = new Map<string, string>();
  const paths = new Map<string, { path: string; symbol?: string }>();
  const add = (path: unknown, symbol?: unknown) => {
    if (typeof path !== "string") return;
    path = path.replace(/^translation_unit:/, "");
    if (!/\.(?:c|h|cc|cpp|cxx|hpp|inc)$/i.test(path as string)) return;
    const key = path as string;
    if (!paths.has(key) || !paths.get(key)?.symbol) paths.set(key, {
      path: key, ...(typeof symbol === "string" ? { symbol } : {}),
    });
  };
  for (const entry of entries) {
    if (entry.entity_kind !== "translation_unit" || typeof entry.entity_locator !== "string") continue;
    const id = record(record(entry.record).subject).id;
    if (typeof id === "string") units.set(id, entry.entity_locator);
  }
  // Targets first so a large unit starts near the subject under investigation.
  for (const entry of entries) {
    if (entry.kind !== "target") continue;
    const detail = record(entry.detail);
    const symbol = detail.symbol ?? record(record(entry.record).subject).symbol;
    const locator = record(record(entry.material).source).locator;
    if (typeof locator === "string") {
      try { const parsed = parseLocator(locator); if (parsed.kind === "code") add(parsed.path, symbol); } catch { /* malformed span */ }
    }
    add(units.get(String(detail.unit_entity_id ?? "")), symbol);
    for (const link of Array.isArray(record(entry.record).links) ? record(entry.record).links as unknown[] : []) {
      const other = record(record(link).other);
      if (other.kind === "translation_unit") add(other.locator, symbol);
    }
  }
  for (const entry of entries) if (entry.entity_kind === "translation_unit") add(entry.entity_locator);
  return [...paths.values()];
}

/** A file cannot be shown: it is outside the checkout or too large. */
class SourceFileRefused extends Data.TaggedError("SourceFileRefused")<{ readonly message: string }> {}

/** Keep canonical source spans in the subject records; this separate block is a reading aid. */
export function librarianSourceContext(subjects: unknown, options: LibrarianSourceContextOptions): string {
  return runSync(librarianSourceContextEffect(subjects, options));
}

/** One file's reading view. Any failure (missing file, outside the checkout, too large) is the caller's fallback. */
const renderFile = (
  file: SourceContextFile | { path: string; symbol?: string },
  checkoutRoot: string | undefined,
  options: LibrarianSourceContextOptions,
) => Effect.gen(function* () {
  let source: string;
  if ("source" in file) source = file.source;
  else {
    if (checkoutRoot === undefined) return yield* new SourceFileRefused({ message: "checkout_unavailable" });
    const absolute = yield* fromSync(() => realpathSync(resolve(checkoutRoot, file.path)));
    const rel = relative(checkoutRoot, absolute);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return yield* new SourceFileRefused({ message: "path_outside_checkout" });
    if ((yield* fromSync(() => statSync(absolute).size)) > SOURCE_VIEW_MAX_BYTES) return yield* new SourceFileRefused({ message: "file_too_large" });
    source = yield* fromSync(() => readFileSync(absolute, "utf8"));
  }
  if (Buffer.byteLength(source) > SOURCE_VIEW_MAX_BYTES) return yield* new SourceFileRefused({ message: "file_too_large" });
  const viewOptions = { maxChars: 8000, maxLines: 240, startLine: sourceViewStartLine(source, file.symbol ?? "", 8000) };
  const view = options.sourceNames === undefined
    ? yield* sourceViewForTextEffect(file.path, source, { ...viewOptions, gameId: options.game?.gameId })
    : yield* fromSync(() => renderSourceView({ ...viewOptions, path: file.path, source, names: options.sourceNames ?? [] }));
  return formatSourceView(view);
});

export const librarianSourceContextEffect = (subjects: unknown, options: LibrarianSourceContextOptions): Effect.Effect<string> => Effect.gen(function* () {
  const files = options.sourceFiles ?? librarianSourcePaths(subjects);
  const unique = [...new Map(files.map((file) => [file.path, file])).values()];
  if (!unique.length) return "No source files identified in these subjects. Use knowledge_render_file when a source/header path is found.";
  let checkoutRoot: string | undefined;
  if (options.sourceFiles === undefined) {
    const resolved = yield* Effect.gen(function* () {
      const root = options.checkoutRoot
        ?? (yield* resolveKnowledgeCheckoutEffect({ gameId: options.game?.gameId ?? "melee", stateDir: options.stateDir })).checkoutRoot;
      return yield* fromSync(() => realpathSync(root));
    }).pipe(Effect.map(Option.some), Effect.catchCause(() => Effect.succeed(Option.none<string>())));
    if (Option.isNone(resolved)) return "File reading views unavailable: checkout unavailable. Resolve canonical evidence and use knowledge_render_file when available.";
    checkoutRoot = resolved.value;
  }
  const rendered: string[] = [];
  for (const file of unique.slice(0, 4)) {
    rendered.push(yield* renderFile(file, checkoutRoot, options).pipe(
      Effect.catchCause(() => Effect.succeed(`File reading view unavailable for ${JSON.stringify(file.path)}. Use knowledge_render_file or resolve canonical evidence.`)),
    ));
  }
  if (unique.length > 4) rendered.push(`${unique.length - 4} additional files omitted. Use knowledge_render_file for other subject files.`);
  return rendered.join("\n\n");
});
