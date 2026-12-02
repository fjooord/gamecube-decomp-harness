/** Refresh the read-only source snapshot used by the three Knowledge UI previews.
 * Run: bun analysis/scripts/export-knowledge-browser.ts
 * KB records still load live through the existing HTTP API. No server restart needed.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { parser } from "@lezer/cpp";
import { Console, Data, Effect } from "effect";
import { renderSourceView, type SourceName, type SourceViewSymbol } from "../../apps/server/src/core/knowledge-v2/source-view";
import { fromSync, type Rejected, runPromise } from "../../apps/server/src/core/shared/run";
import { exportKnowledgeIndexEffect } from "./export-knowledge-index";

/** A source file did not render whole: a status other than ok, or omitted symbols. */
class SourceExportError extends Data.TaggedError("SourceExportError")<{ readonly message: string }> {}

const root = resolve(import.meta.dir, "../..");
const checkout = resolve(root, "games/melee/checkout");
const output = resolve(root, "apps/frontend/public/knowledge-source/melee");

const main = Effect.gen(function* () {
  const revision = (yield* fromSync(() => execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }))).trim();
  const db = yield* fromSync(() => new Database(resolve(root, "games/melee/knowledge/knowledge.sqlite"), { readonly: true }));
  yield* Effect.gen(function* () {
    const names = yield* fromSync(() => db.query<SourceName, []>(`SELECT t.symbol,t.stable_key,e.locator source_path,
 f.value,f.confidence,f.id fact_id,f.updated_at FROM target t JOIN entity e ON e.id=t.unit_entity_id
 LEFT JOIN fact f ON f.target_id=t.id AND f.type='inferred_name'
 WHERE t.kind='function' AND t.identity_status='current'`).all());
    const bySymbol = new Map<string, SourceName[]>();
    for (const name of names) bySymbol.set(name.symbol, [...bySymbol.get(name.symbol) ?? [], name]);
    const units = yield* fromSync(() => db.query<{path: string; unit: string; targets: number; facts: number}, []>(`SELECT e.locator path,MIN(t.unit) unit,
 COUNT(DISTINCT t.id) targets,COUNT(f.id) facts FROM entity e JOIN target t ON t.unit_entity_id=e.id
 LEFT JOIN fact f ON f.target_id=t.id WHERE t.identity_status='current' GROUP BY e.id`).all());
    const byPath = new Map(units.map((unit) => [unit.path, unit]));
    const files: Array<{path: string; unit: string | null; targets: number; facts: number; lines: number}> = [];
    const exportFile = (path: string) => Effect.gen(function* () {
      const sourcePath = relative(checkout, path);
      const canonical = yield* fromSync(() => readFileSync(path, "utf8"));
      const words = new Set(canonical.match(/[A-Za-z_]\w*/g) ?? []);
      const relevant = [...words].flatMap((word) => bySymbol.get(word) ?? []);
      const parts: string[] = [];
      const symbols = new Map<string, SourceViewSymbol>();
      let startLine = 1;
      for (;;) {
        const from = startLine;
        const view = yield* fromSync(() => renderSourceView({ path: sourcePath, source: canonical, names: relevant, startLine: from, maxLines: 100, maxChars: 64000 }));
        if (view.status !== "ok") return yield* new SourceExportError({ message: `${sourcePath}:${startLine}: ${view.status}` });
        if(view.symbols_omitted) return yield* new SourceExportError({ message: `${sourcePath}:${startLine}: omitted ${view.symbols_omitted} symbols` });
        parts.push(view.content);
        for (const symbol of view.symbols) symbols.set(`${symbol.canonical}:${symbol.status}`, symbol);
        if (view.next_line === null) break;
        startLine = view.next_line;
      }
      const definitions: Record<string, number> = {};
      yield* fromSync(() => parser.parse(canonical).iterate({ enter(ref) {
        if (ref.name !== "FunctionDefinition") return;
        const id = ref.node.getChild("FunctionDeclarator")?.getChild("Identifier");
        if (id) definitions[canonical.slice(id.from,id.to)] = canonical.slice(0,ref.from).split("\n").length;
      }}));
      const unit = byPath.get(sourcePath);
      const item = { path: sourcePath, unit: unit?.unit ?? null, targets: unit?.targets ?? 0, facts: unit?.facts ?? 0, lines: canonical.split("\n").length };
      files.push(item);
      const destination = resolve(output, `${sourcePath}.json`);
      yield* fromSync(() => {
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, JSON.stringify({ ...item, revision, canonical, rendered: parts.join("\n"), symbols: [...symbols.values()], definitions }));
      });
      if (files.length % 500 === 0) yield* Console.log(`Exported ${files.length} source files`);
    });
    const visit = (directory: string): Effect.Effect<void, SourceExportError | Rejected> => Effect.gen(function* () {
      for (const entry of yield* fromSync(() => readdirSync(directory, { withFileTypes: true }))) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) yield* visit(path);
        else if (/\.[ch]$/.test(entry.name)) yield* exportFile(path);
      }
    });
    yield* visit(resolve(checkout, "src"));
    files.sort((a,b) => a.path.localeCompare(b.path));
    yield* fromSync(() => writeFileSync(resolve(output, "manifest.json"), JSON.stringify({ revision, generatedAt: new Date().toISOString(), files })));
    yield* Console.log(`Exported ${files.length} files at ${revision.slice(0,10)}`);
  }).pipe(Effect.ensuring(Effect.sync(() => db.close())));

  // Keep identity and proposal browsing metadata aligned with each source export.
  yield* exportKnowledgeIndexEffect;
});

runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
