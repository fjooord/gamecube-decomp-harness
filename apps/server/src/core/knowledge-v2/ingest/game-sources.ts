import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { openKnowledgeStoreEffect } from "../storage/store.js";
import { openKnowledgeIndexDbEffect } from "../index/db.js";
import { rebuildSearchIndexesEffect } from "../index/rebuild.js";
import { createEmptyPrArchive, createPastPrsArchive } from "../index/pr-archive.js";
import { importPrs } from "./prs.js";
import { importDiscord } from "./discord.js";
import { importWiki } from "./wiki.js";
import { configuredSourcePathEffect, loadGameSourcesEffect, sourceConfigPathEffect } from "./source-config.js";
import { runSourcePipelineEffect, type SourceAdapter, type SourceCapture, type SourceDefinition, type SourcePipelineOptions, type SourceState } from "./source-pipeline.js";
import { fromPromise, fromSync, type Rejected, runPromise } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** A game source capture, import or index step was refused. */
export class GameSourceError extends Data.TaggedError("GameSourceError")<{ readonly message: string }> {}

const gameSourceError = (message: string) => new GameSourceError({ message });

const files = (root: string, prefix = ""): Effect.Effect<string[], GameSourceError | Rejected> => Effect.gen(function* () {
  const entries = yield* fromSync(() => readdirSync(join(root, prefix), { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)));
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(prefix, entry.name);
    if (entry.isSymbolicLink()) return yield* gameSourceError(`Capture contains a symlink: ${path}`);
    if (entry.isDirectory()) paths.push(...(yield* files(root, path)));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
});
export interface GameSourcePipelineOptions {
  gameId: string;
  gameRoot: string;
  knowledgeRoot: string;
  stateRoot: string;
  operationId: string;
  mode: "bootstrap" | "sync";
  /** Network acquisition is supplied by the caller; absent adapters only capture existing mirrors. */
  acquisitionAdapters?: Record<string, NonNullable<SourceAdapter["acquisition"]>>;
  runCommand?: (command: string[], cwd: string) => Promise<void>;
}
/** Captures local mirrors immutably, imports archival records, and builds local FTS.
 * Network refresh and semantic curation are separate adapter capabilities.
 */
export function runGameSourcePipeline(options: GameSourcePipelineOptions): Promise<{ ready: boolean; sources: SourceState[] }> {
  return runPromise(runGameSourcePipelineEffect(options));
}

type StageResult = Awaited<ReturnType<NonNullable<SourceAdapter["acquisition"]>>>;

export const runGameSourcePipelineEffect = (options: GameSourcePipelineOptions) => Effect.gen(function* () {
  const sources = yield* loadGameSourcesEffect(options.gameRoot, options.gameId);
  yield* sourceConfigPathEffect(options.gameRoot, relative(options.gameRoot, options.knowledgeRoot));
  const ownerPath = join(options.knowledgeRoot, "source-owner.json");
  const owner = JSON.stringify({ game_id: options.gameId });
  const ownerExists = yield* fromSync(() => {
    mkdirSync(options.knowledgeRoot, { recursive: true });
    return existsSync(ownerPath);
  });
  if (ownerExists) {
    if ((yield* fromSync(() => JSON.parse(readFileSync(ownerPath, "utf8")))).game_id !== options.gameId) return yield* gameSourceError("Knowledge source store belongs to another game");
  } else yield* fromSync(() => writeFileSync(ownerPath, owner, { flag: "wx" }));
  for (const kind of ["pr", "discord", "wiki"]) {
    if (sources.filter(source => source.configuration.enabled && source.identity.kind === kind).length > 1) {
      return yield* gameSourceError(`Multiple ${kind} sources need namespaced archival storage before import`);
    }
  }
  const adapters: SourcePipelineOptions["adapters"] = {};
  const evidenceRoot = join(options.stateRoot, "source-captures", options.gameId);
  const captureRoot = (source: SourceDefinition, manifest: string): Effect.Effect<string, GameSourceError> => {
    if (!/^[a-f0-9]{64}$/.test(manifest)) return Effect.fail(gameSourceError("Invalid immutable capture manifest identity"));
    return Effect.succeed(join(evidenceRoot, source.identity.source_id, manifest));
  };
  const sha256 = (path: string) => fromSync(() => createHash("sha256").update(readFileSync(path)).digest("hex"));

  const acquire = (source: SourceDefinition) => Effect.gen(function* () {
    const root = yield* configuredSourcePathEffect(options.gameRoot, source, "capture_root");
    const upstreamRefresh = source.configuration.adapter !== "local-mirror";
    if (upstreamRefresh) {
      const script = yield* configuredSourcePathEffect(options.gameRoot, source, "acquisition_script");
      const command = ["python3", script];
      if (source.identity.kind === "pr") {
        command.push("--repo", source.identity.upstream, "--dump-root", root, "--postmortem-mode", "off", "--fetch-jobs", "4", "--activity", "updated", "--refresh-existing");
        if (options.mode === "bootstrap") command.push("--all-prs");
      } else if (source.identity.kind === "discord") {
        command.push("--source-root", dirname(dirname(root)), "--config", yield* configuredSourcePathEffect(options.gameRoot, source, "channels_config"), "--raw-root", root);
        if (options.mode === "bootstrap") command.push("--bootstrap");
      } else return { status: "unavailable", reason: "Network wiki acquisition is not implemented; configure local-mirror with an explicit export" } satisfies StageResult;
      const runCommand = options.runCommand;
      yield* runCommand ? fromPromise(() => runCommand(command, options.gameRoot)) : runSourceCommandEffect(command, options.gameRoot);
    }
    if (!existsSync(root)) return { status: "unavailable", reason: `Capture input is missing: ${root}` } satisfies StageResult;
    const hashes: Record<string, string> = {};
    for (const path of yield* files(root)) hashes[path] = yield* sha256(join(root, path));
    if (source.identity.kind === "wiki" && !Object.hasOwn(hashes, "index.jsonl")) return { status: "unavailable", reason: "Wiki mirror is missing index.jsonl" } satisfies StageResult;
    const channelConfig = source.identity.kind === "discord" ? yield* configuredSourcePathEffect(options.gameRoot, source, "channels_config") : undefined;
    if (channelConfig) hashes["_channels.json"] = yield* sha256(channelConfig);
    const completenessPath = join(root, "capture-manifest.json");
    const completeness = existsSync(completenessPath) ? yield* fromSync(() => JSON.parse(readFileSync(completenessPath, "utf8"))) : undefined;
    const authoritativeEmpty = completeness?.complete === true && completeness?.item_count === 0
      && completeness?.identity?.game_id === source.identity.game_id
      && completeness?.identity?.source_id === source.identity.source_id
      && completeness?.identity?.upstream === source.identity.upstream;
    if (source.identity.kind === "pr") {
      const prsRoot = yield* sourceConfigPathEffect(root, String(source.configuration.scope.prs_subdir ?? "."));
      const prs = existsSync(prsRoot) ? yield* fromSync(() => readdirSync(prsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^pr-\d+$/.test(entry.name))) : [];
      if (!prs.length && !authoritativeEmpty) return { status: "unavailable", reason: "PR capture has no records or authoritative empty manifest" } satisfies StageResult;
      for (const pr of prs) {
        if (!existsSync(join(prsRoot, pr.name, "raw/pr.json")) && !existsSync(join(prsRoot, pr.name, "counts.json"))) return { status: "unavailable", reason: `Incomplete PR capture: ${pr.name}` } satisfies StageResult;
      }
    }
    if (source.identity.kind === "discord" && channelConfig) {
      const channels: Array<{ id: string }> = yield* fromSync(() => JSON.parse(readFileSync(channelConfig, "utf8")).channels?.filter((channel: { enabled?: boolean }) => channel.enabled !== false) ?? []);
      if (!channels.length && !authoritativeEmpty) return { status: "unavailable", reason: "Discord capture has no configured channels or authoritative empty manifest" } satisfies StageResult;
      for (const channel of channels) {
        const exports = Object.keys(hashes).filter(path => path.startsWith(`${channel.id}/`) && /\/\d{4}-\d{2}\.jsonl$/.test(path));
        const hasMessages = yield* fromSync(() => exports.some(path => readFileSync(join(root, path), "utf8").trim().length > 0));
        if (!hasMessages && !authoritativeEmpty) return { status: "unavailable", reason: `Discord channel ${channel.id} has no messages or authoritative empty manifest` } satisfies StageResult;
      }
    }
    const manifest = createHash("sha256").update(JSON.stringify([source.identity, hashes])).digest("hex");
    const destination = yield* captureRoot(source, manifest);
    if (!existsSync(destination)) {
      const staging = `${destination}.tmp`;
      yield* fromSync(() => mkdirSync(dirname(destination), { recursive: true }));
      yield* Effect.gen(function* () {
        yield* fromSync(() => {
          cpSync(root, join(staging, "data"), { recursive: true });
          if (channelConfig) cpSync(channelConfig, join(staging, "channels.json"));
        });
        const copiedPaths = yield* files(join(staging, "data"));
        if (JSON.stringify(copiedPaths.sort()) !== JSON.stringify(Object.keys(hashes).filter(path => path !== "_channels.json").sort())) return yield* gameSourceError("Source file set changed during capture");
        // Refuse a mirror changed during copying instead of publishing mixed input.
        for (const [path, expected] of Object.entries(hashes)) {
          const copied = path === "_channels.json" ? join(staging, "channels.json") : join(staging, "data", path);
          if ((yield* sha256(copied)) !== expected) return yield* gameSourceError(`Source changed during capture: ${path}`);
        }
        yield* fromSync(() => {
          writeFileSync(join(staging, "manifest.json"), JSON.stringify({ identity: source.identity, content_hashes: hashes }));
          renameSync(staging, destination);
        });
      }).pipe(Effect.ensuring(Effect.sync(() => rmSync(staging, { recursive: true, force: true }))));
    }
    return { status: "complete", capture: { manifest, content_hashes: hashes, revisions: [], cursor: {}, acquisition_origin: upstreamRefresh ? "upstream" : "local_mirror", upstream_refreshed: upstreamRefresh }, counts: { files: Object.keys(hashes).length } } satisfies StageResult;
  });

  const importStage = (source: SourceDefinition, capture: SourceCapture | undefined) => Effect.gen(function* () {
    if (!capture) return yield* gameSourceError("Import requires an immutable capture");
    const snapshot = yield* captureRoot(source, capture.manifest);
    const root = join(snapshot, "data");
    const store = yield* openKnowledgeStoreEffect({ knowledgeRoot: options.knowledgeRoot });
    return yield* Effect.gen(function* () {
      let result: { inserted: number; skipped: number };
      if (source.identity.kind === "pr") {
        const prsRoot = yield* sourceConfigPathEffect(root, String(source.configuration.scope.prs_subdir ?? "."));
        result = yield* fromSync(() => importPrs(store, { prsRoot, sourceIdentity: { ...source.identity, kind: "pr" } }));
      } else if (source.identity.kind === "discord") result = yield* fromSync(() => importDiscord(store, { rawRoot: root, channelsConfigPath: join(snapshot, "channels.json") }));
      else {
        // A partial wiki download must fail, retaining its old citations and cursor.
        const lines = yield* fromSync(() => readFileSync(join(root, "index.jsonl"), "utf8").split(/\r?\n/).filter(Boolean));
        for (const line of lines) {
          const page = yield* fromSync(() => JSON.parse(line));
          if (typeof page.path !== "string" || !existsSync(join(root, "pages", page.path.split("/").at(-1) ?? ""))) return yield* gameSourceError(`Missing wiki page: ${page.path}`);
        }
        result = yield* fromSync(() => importWiki(store, { dataRoot: root }));
      }
      return { status: "complete", counts: { inserted: result.inserted, skipped: result.skipped } } satisfies StageResult;
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  });

  const searchIndexStage = (source: SourceDefinition, capture: SourceCapture | undefined) => Effect.gen(function* () {
    if (!capture) return yield* gameSourceError("Search indexing requires a capture");
    const store = yield* openKnowledgeStoreEffect({ knowledgeRoot: options.knowledgeRoot });
    return yield* Effect.gen(function* () {
      const index = yield* openKnowledgeIndexDbEffect({ knowledgeRoot: options.knowledgeRoot });
      return yield* Effect.gen(function* () {
        const archive = source.identity.kind === "pr" ? createPastPrsArchive(join(yield* captureRoot(source, capture.manifest), "data"), source.identity.upstream) : createEmptyPrArchive();
        const result = yield* rebuildSearchIndexesEffect(store, index, { fts: true, embeddings: false, sources: [source.identity.kind], prArchive: archive, gameId: options.gameId });
        return { status: "complete", counts: { indexed: result.fts?.[source.identity.kind] ?? 0 } } satisfies StageResult;
      }).pipe(Effect.ensuring(Effect.sync(() => index.close())));
    }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
  });

  for (const source of sources) {
    const key = `${source.configuration.adapter}@${source.configuration.adapter_version}`;
    const supported = { pr: "github-prs@1", discord: "discord-cli@1", wiki: "mediawiki@1" };
    if (key !== supported[source.identity.kind] && key !== "local-mirror@1") continue;
    // The adapter API is Promise-shaped: the pipeline awaits each stage through fromPromise.
    adapters[key] = {
      acquisition: options.acquisitionAdapters?.[key] ?? ((context) => runPromise(acquire(context.source))),
      import: (context) => runPromise(importStage(context.source, context.capture)),
      search_index: (context) => runPromise(searchIndexStage(context.source, context.capture)),
    };
  }
  return yield* runSourcePipelineEffect({ ...options, sources, adapters });
});

const runSourceCommandEffect = (command: string[], cwd: string) => Effect.gen(function* () {
  const child = yield* fromSync(() => Bun.spawn(command, { cwd, stdout: "ignore", stderr: "pipe" }));
  const timer = setTimeout(() => child.kill("SIGKILL"), 30 * 60 * 1000);
  yield* Effect.gen(function* () {
    const [code, error] = yield* fromPromise(() => Promise.all([child.exited, new Response(child.stderr).text()]));
    if (code !== 0) return yield* gameSourceError(`Source acquisition exited ${code}: ${error.slice(-4000)}`);
  }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timer))));
});
