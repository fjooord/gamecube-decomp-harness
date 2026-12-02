import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { resolveGameEffect, sandboxRuntimeOptions } from "../../../../../apps/server/src/core/game-registry/resolver.js";
import { gameLayoutPath, readGameConfigWithLocalEffect } from "../../../../../apps/server/src/core/game-registry/config.js";
import { fromSync, runPromise, runSync, tryCatch } from "../../../../../apps/server/src/core/shared/run.js";
import { gameToolsRoot } from "../../../../../apps/server/src/core/tools/platform.js";
import { resolveRegisteredToolEffect } from "../../../../../apps/server/src/core/tools/resolver.js";
import { ASM_WINDOW_INDEX_FILES, ASM_WINDOW_SEARCH_TOOL_ID } from "../../../../../apps/server/src/core/tools/wrappers/asm-window-search.js";
import { Console, Data, Effect, Schema } from "effect"

/** The image inputs are invalid: a bad game ID, policy, path or argument. */
export class BundlePlanError extends Data.TaggedError("BundlePlanError")<{ readonly message: string }> {}

/** Traced MWCC versions every image carries (contract: build/compilers-traced/GC/<ver>/mwcceppc.exe). */
export const TRACED_COMPILER_VERSIONS = ["1.1p1", "1.2.5", "1.2.5n"] as const;

export const TracedRequirement = Schema.Struct({
  required: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  stock_exclusions: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))))
})
export type TracedRequirement = typeof TracedRequirement.Type

/**
 * A game's traced-compiler policy from `traced_compilers` in
 * games/<id>/config/worker-image.json: `required` versions (the bundle fails
 * when the evidence gate would disable one, unless --allow-disabled-traced) and
 * `stock_exclusions`, the units per version the stock compiler itself cannot
 * build, the only stock failures a byte-identity sweep may contain.
 */
const tracedRequirement = (gameDir: string) => Effect.gen(function* () {
  const path = gameLayoutPath(gameDir, "config/worker-image.json");
  if (!existsSync(path)) {
    const none: TracedRequirement = { required: [], stock_exclusions: {} };
    return none;
  }
  const config = (yield* fromSync(() => JSON.parse(readFileSync(path, "utf8")))) as { traced_compilers?: { required?: unknown; stock_exclusions?: unknown } };
  const required = config.traced_compilers?.required ?? [];
  const exclusions = config.traced_compilers?.stock_exclusions ?? {};
  const known: readonly string[] = TRACED_COMPILER_VERSIONS;
  if (!Array.isArray(required) || required.some((v) => typeof v !== "string" || !known.includes(v))) {
    return yield* new BundlePlanError({ message: `${path}: traced_compilers.required must list versions from ${known.join(", ")}` });
  }
  if (!exclusions || typeof exclusions !== "object" || Array.isArray(exclusions)
      || Object.entries(exclusions).some(([v, units]) => !known.includes(v) || !Array.isArray(units)
        || units.some((u) => typeof u !== "string" || !u))) {
    return yield* new BundlePlanError({ message: `${path}: traced_compilers.stock_exclusions must map versions to unit lists` });
  }
  const requirement: TracedRequirement = { required: required as string[], stock_exclusions: exclusions as Record<string, string[]> };
  return requirement;
});

/** Every game's traced policy: traced binaries are shared, so each game that needs a version must have evidence. */
const tracedRequirements = (harnessRoot: string) => Effect.gen(function* () {
  const games = join(harnessRoot, "games");
  const entries = yield* fromSync(() => readdirSync(games, { withFileTypes: true }));
  const specs = yield* Effect.forEach(
    entries.filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9_-]*$/.test(entry.name) && existsSync(join(games, entry.name, "game.json"))),
    (entry) => tracedRequirement(join(games, entry.name)).pipe(Effect.map((spec) => [entry.name, spec] as const)),
  );
  const requirements: Record<string, TracedRequirement> = Object.fromEntries(specs
    .filter(([, spec]) => spec.required.length > 0 || Object.keys(spec.stock_exclusions).length > 0)
    .sort(([a], [b]) => a.localeCompare(b)));
  return requirements;
});

/**
 * Host shared-data root of the asm-window index, resolved like worker-job.ts's
 * sandboxToolData so the baked copy is the tree provisioning would upload.
 * Falls back to the default layout when the tool registry cannot resolve.
 */
const asmWindowDataRoot = (gameId: string, descriptorPath: string, gameDir: string): Effect.Effect<string> =>
  tryCatch(
    resolveRegisteredToolEffect({ game: { gameId, descriptorPath } }, ASM_WINDOW_SEARCH_TOOL_ID).pipe(Effect.map((tool) => tool.sharedDataRoot)),
    () => Effect.succeed(gameLayoutPath(gameDir, `runtime/tool-data/${ASM_WINDOW_SEARCH_TOOL_ID}`)),
  );

/** The options of a bundle plan: the harness root, the game, and an optional profile and checkout override. */
export interface BundlePlanOptions {
  harnessRoot: string;
  gameId: string;
  profile?: string | undefined;
  checkout?: string | undefined;
}

/** Resolve image inputs without reading credentials or opening runtime databases. */
export const bundlePlanEffect = (options: BundlePlanOptions) => Effect.gen(function* () {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(options.gameId)) return yield* new BundlePlanError({ message: "Invalid game ID" });
  const game = yield* resolveGameEffect({ orchestratorRoot: resolve(options.harnessRoot), gameId: options.gameId });
  if (!existsSync(game.descriptorPath)) return yield* new BundlePlanError({ message: `Game descriptor does not exist: ${game.descriptorPath}` });
  const sandbox = yield* fromSync(() => sandboxRuntimeOptions(game, options.profile));
  const checkout = resolve(options.checkout || game.repoRoot);
  // An unset report path resolves to the checkout itself, which the check below refuses.
  const reportPath = relative(checkout, resolve(checkout, game.validation.reportPath ?? ""));
  if (!reportPath || isAbsolute(reportPath) || reportPath === ".." || reportPath.startsWith(`..${sep}`)) {
    return yield* new BundlePlanError({ message: "Image report path must be inside the checkout" });
  }
  // These values become Dockerfile arguments. Keep paths portable and unambiguous.
  if (!/^\/[a-zA-Z0-9_/-]+$/.test(sandbox.workspace_root)
      || sandbox.workspace_root === "/" || posix.normalize(sandbox.workspace_root) !== sandbox.workspace_root
      || sandbox.workspace_root.split("/").includes("..")) {
    return yield* new BundlePlanError({ message: "Sandbox workspace_root must be a normalized absolute Linux directory" });
  }
  // The map-symbol validator reads the linker map out of the extracted disc
  // (`orig/<version>/files/...`). The disc image itself stays out of the
  // bundle; the shell extracts just the map from `orig/<version>/` at bake time.
  const symbolCheckMap = game.validation.symbolCheck?.map ?? "";
  const discDir = symbolCheckMap ? symbolCheckMap.split("/").slice(0, 2).join("/") : "";
  if (symbolCheckMap && (!/^orig\/[A-Za-z0-9_.-]+\/.+/.test(symbolCheckMap) || symbolCheckMap.split("/").includes(".."))) {
    return yield* new BundlePlanError({ message: "validation.symbolCheck.map must live under orig/<version>/ inside the checkout" });
  }
  const config = yield* readGameConfigWithLocalEffect(game.descriptorPath);
  const tools = config.tools as { toolsRoot?: unknown } | undefined;
  const toolsRoot = yield* fromSync(() => gameToolsRoot({ gameDir: game.gameDir, stateDir: game.stateDir,
    ...(typeof tools?.toolsRoot === "string" ? { toolsRoot: tools.toolsRoot } : {}) }));
  const plan = {
    schemaVersion: 1,
    gameId: game.gameId,
    checkout,
    reportPath,
    toolsRoot,
    profile: options.profile?.trim() || game.sandbox.default_profile || "default",
    snapshotName: sandbox.snapshot_name,
    workspaceRoot: sandbox.workspace_root,
    resourceClass: sandbox.resource_class,
    payloadDirectory: `daytona-${game.gameId}-image`,
    // Checkout-relative linker map baked for the symbol-check task ("" when the game has none) and the disc directory it is extracted from.
    symbolCheckMap,
    discDir,
    // Standards staged into the image (harness-relative); the shell requires both.
    globalStandardsDir: "knowledge/global/sources/injectable/decomp_standards/standards",
    gameStandardsDir: `games/${game.gameId}/knowledge/sources/injectable/decomp_standards/standards`,
    // Prebuilt traced compilers with their evidence (untracked, from compiler/mwcc_alloc/native/build.sh
    // and validate/byte_identity.py): <dir>/<ver>/{mwcceppc.exe,lmgr326b.dll}, <dir>/CAPABILITIES.json,
    // <dir>/validation/*.json. The bundle's --traced-compilers overrides the directory.
    tracedCompilersDir: gameLayoutPath(game.gameDir, "runtime/tool-data/mwcc_native"),
    tracedCompilerVersions: [...TRACED_COMPILER_VERSIONS],
    tracedCompilersRequired: (yield* tracedRequirement(game.gameDir)).required,
    // Optional prebuilt asm-window index baked at /opt/tool-data/<toolId>/<file> with a .ready stamp.
    asmWindowToolId: ASM_WINDOW_SEARCH_TOOL_ID,
    asmWindowDataRoot: yield* asmWindowDataRoot(game.gameId, game.descriptorPath, game.gameDir),
    asmWindowIndexFiles: [...ASM_WINDOW_INDEX_FILES],
    // Written to traced-compilers/requirements.json for the image's evidence gate.
    tracedRequirements: yield* tracedRequirements(resolve(options.harnessRoot)),
  };
  if (Object.values(plan).some((value) => typeof value === "string" && /[\r\n\0]/.test(value))) {
    return yield* new BundlePlanError({ message: "Image plan paths cannot contain newlines or NUL bytes" });
  }
  return plan;
});

/** The resolved plan, or a throw with the reason. */
export function bundlePlan(options: BundlePlanOptions) {
  return runSync(bundlePlanEffect(options));
}

/** CLI: bun bundle-plan.ts <harness root> <game ID> [profile] [checkout]. */
const main = Effect.gen(function* () {
  const [harnessRoot, gameId, profile, checkout] = process.argv.slice(2);
  if (!harnessRoot || !gameId) return yield* new BundlePlanError({ message: "Expected harness root, game ID, optional profile and checkout" });
  const plan = yield* bundlePlanEffect({ harnessRoot, gameId, profile, checkout });
  // Fixed positional records: the shell reads these as data, never as shell code.
  yield* Console.log([plan.checkout, plan.toolsRoot, plan.reportPath, plan.payloadDirectory,
    plan.workspaceRoot, plan.symbolCheckMap, plan.discDir, plan.tracedCompilersDir,
    plan.tracedCompilerVersions.join(","), plan.tracedCompilersRequired.join(","),
    JSON.stringify({ games: plan.tracedRequirements }), plan.asmWindowToolId, plan.asmWindowDataRoot,
    plan.asmWindowIndexFiles.join(","), JSON.stringify(plan)].join("\n"));
});

if (import.meta.main) {
  runPromise(main).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
