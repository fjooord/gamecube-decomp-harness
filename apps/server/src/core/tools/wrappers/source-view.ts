/** Read the worker's current sandbox file, then apply a host-side read-only KB projection. */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { type KnowledgeCheckoutError, resolveKnowledgeCheckoutEffect } from "@server/core/knowledge-v2/checkout.js";
import type { GameConfigError } from "@server/core/game-registry/errors.js";
import type { HarnessStateError } from "@server/core/harness-state/state.js";
import { formatSourceView, SOURCE_VIEW_MAX_BYTES, sourceViewForTextEffect } from "@server/core/knowledge-v2/source-view.js";
import type { AgentToolRegistration, AgentToolRuntimeContext } from "../types.js";
import { jsonToolResult } from "../runtime/results.js";
import { Data, Effect } from "effect";
import { fromPromise, fromSync, type Rejected, runPromise, tryCatch } from "@server/core/shared/run";

const EXTENSIONS = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".inc"]);
const SANDBOX_READ = `import json,pathlib,sys
root=pathlib.Path(sys.argv[1]).resolve()
path=(root/sys.argv[2]).resolve()
if not path.is_relative_to(root): raise ValueError('path_outside_checkout')
if path.stat().st_size>int(sys.argv[3]): raise ValueError('file_too_large')
with path.open('rb') as f: data=f.read(int(sys.argv[3])+1)
if len(data)>int(sys.argv[3]): raise ValueError('file_too_large')
print(json.dumps({'source':data.decode('utf-8')}))`;

/** A source-view read was refused: the path leaves the checkout, is not C source, or the file is unusable. */
export class SourceViewReadError extends Data.TaggedError("SourceViewReadError")<{ readonly message: string }> {}

const refused = (message: string) => new SourceViewReadError({ message });

/** Reads one C source file for the source view: from the claim sandbox when present, else from the host checkout. */
export const readSourceViewFileEffect = (
  context: AgentToolRuntimeContext,
  path: string,
): Effect.Effect<{ path: string; source: string }, SourceViewReadError | KnowledgeCheckoutError | GameConfigError | HarnessStateError | Rejected> => Effect.gen(function* () {
  const root = context.role === "worker" ? context.cwd : context.knowledgeCheckoutRoot ?? (yield* resolveKnowledgeCheckoutEffect({
    gameId: context.game?.gameId ?? "melee",
    ...(context.stateDir === undefined ? {} : { stateDir: context.stateDir }),
  })).checkoutRoot;
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (!path || !rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || path.includes("\0")) return yield* refused("path_outside_checkout");
  if (!EXTENSIONS.has(extname(rel).toLowerCase())) return yield* refused("expected_c_source_file");
  const sandbox = context.sandboxHandle;
  if (sandbox) {
    // Read in the claim sandbox, never the host's possibly stale copy. Python resolves symlinks there.
    const result = yield* fromPromise(() => sandbox.exec(["python3", "-c", SANDBOX_READ, root, rel, String(SOURCE_VIEW_MAX_BYTES)], { cwd: root, timeoutMs: 10_000 }));
    if (result.exitCode !== 0) {
      return yield* refused(result.stderr.includes("path_outside_checkout") ? "path_outside_checkout"
        : result.stderr.includes("file_too_large") ? "file_too_large" : "file_unavailable");
    }
    const payload: unknown = yield* fromSync(() => JSON.parse(result.stdout));
    const source = typeof payload === "object" && payload !== null && "source" in payload ? payload.source : undefined;
    if (typeof source !== "string" || Buffer.byteLength(source) > SOURCE_VIEW_MAX_BYTES) return yield* refused("invalid_source_response");
    return { path: rel, source };
  }
  const realRoot = yield* fromSync(() => realpathSync(root));
  const realFile = yield* fromSync(() => realpathSync(resolved));
  const realRel = relative(realRoot, realFile);
  if (realRel === ".." || realRel.startsWith("../") || isAbsolute(realRel)) return yield* refused("path_outside_checkout");
  if ((yield* fromSync(() => statSync(realFile))).size > SOURCE_VIEW_MAX_BYTES) return yield* refused("file_too_large");
  return { path: rel, source: yield* fromSync(() => readFileSync(realFile, "utf8")) };
});

export function readSourceViewFile(context: AgentToolRuntimeContext, path: string): Promise<{ path: string; source: string }> {
  return runPromise(readSourceViewFileEffect(context, path));
}

export const sourceViewToolRegistration: AgentToolRegistration = {
  id: "knowledge_render_file",
  purpose: "Read current C source with proposed KB function names and a canonical-symbol footer.",
  allowedRoles: ["worker", "librarian"],
  capabilities: ["knowledge_v2", "source_reading"],
  create(context) {
    return {
      name: "knowledge_render_file", label: "Read With Proposed Names",
      description: "Read a current C/C++ source or header file using proposed KB function names. Reads the worker sandbox when present. Returns a bounded reading view with original line numbers, a content hash, and canonical-to-proposed symbol mappings. Use it to understand behavior and notice missing or inconsistent operations. It does not edit files or establish that guessed names are correct. Read canonical source before patching; use canonical symbols in compiler tools and citations.",
      promptSnippet: "knowledge_render_file: read current code using proposed names, with canonical mappings and continuation lines.",
      parameters: {
        type: "object", properties: {
          path: { type: "string", description: "Source/header path inside the current checkout." },
          start_line: { type: "integer", minimum: 1, description: "First original source line. Use next_line to continue." },
          max_lines: { type: "integer", minimum: 1, maximum: 2000 },
        }, required: ["path"], additionalProperties: false,
      },
      executionMode: "parallel",
      execute: (_id, params) => runPromise(tryCatch(
        Effect.gen(function* () {
          const file = yield* readSourceViewFileEffect(context, String(params.path ?? ""));
          const gameId = context.game?.gameId;
          const view = yield* sourceViewForTextEffect(file.path, file.source, {
            ...(gameId === undefined ? {} : { gameId }),
            ...(typeof params.start_line === "number" ? { startLine: params.start_line } : {}),
            ...(typeof params.max_lines === "number" ? { maxLines: params.max_lines } : {}),
          });
          return jsonToolResult("knowledge_render_file", {
            status: view.status, path: view.path, source_sha256: view.source_sha256,
            start_line: view.start_line, end_line: view.end_line, next_line: view.next_line,
            content: yield* fromSync(() => formatSourceView(view)),
          });
        }),
        (error) => Effect.succeed(jsonToolResult("knowledge_render_file", { status: "unavailable", reason: error instanceof Error ? error.message : String(error) })),
      )),
    };
  },
};
