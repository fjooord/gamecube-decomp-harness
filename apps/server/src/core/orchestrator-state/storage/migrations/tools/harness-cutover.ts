import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Data, Effect } from "effect";
import { gameConfigurationRevision } from "@server/core/game-registry/config-revision.js";
import { resolveGameEffect } from "@server/core/game-registry/resolver.js";
import { transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import { fromSync, type Rejected, runSync, tryCatch } from "@server/core/shared/run";
import { configureConnection } from "../../ddl.js";
import { immediateTransactionEffect } from "../../transaction.js";
import { storageMigrations, runStorageMigrationsEffect } from "../index.js";
import { databaseFingerprints } from "../007-retire-cycle-ownership.js";
import {
  applyReconciliationEffect,
  type CutoverReconciliation,
  readReconciliationEffect,
  type ReconciliationOriginals,
  verifyReconciliationEffect,
} from "./reconcile-cutover.js";
import { importLegacyHarnessEffect } from "./import-legacy-ownership.js";

/** The legacy import was refused, or it failed after the backup. */
export class LegacyCutoverError extends Data.TaggedError("LegacyCutoverError")<{ readonly message: string; readonly cause?: unknown }> {}

const fail = (message: string) => new LegacyCutoverError({ message });

export interface LegacyImportCliOptions {
  mode: "preview" | "apply";
  stateDir: string;
  gameId: string;
  worktree: string;
  configurationRevision?: string | undefined;
  orchestratorRoot?: string | undefined;
  commandId: string;
  reconciliationFile?: string | undefined;
}

const LEGACY_IMPORT_ARGS = ["--state-dir", "--game-id", "--worktree", "--configuration-revision", "--command-id", "--orchestrator-root", "--reconciliation-file"];
const OPTIONAL_LEGACY_IMPORT_ARGS = ["--configuration-revision", "--orchestrator-root", "--reconciliation-file"];

export const parseLegacyImportArgsEffect = (args: string[]): Effect.Effect<LegacyImportCliOptions, LegacyCutoverError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    let mode: LegacyImportCliOptions["mode"] | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (arg === "--preview" || arg === "--apply") {
        if (mode) return yield* fail("Specify exactly one of --preview or --apply");
        mode = arg === "--preview" ? "preview" : "apply";
      } else {
        if (!LEGACY_IMPORT_ARGS.includes(arg)) return yield* fail(`Unknown argument: ${arg}`);
        if (values.has(arg)) return yield* fail(`Duplicate argument: ${arg}`);
        const value = args[++i];
        if (!value?.trim() || value.startsWith("--")) return yield* fail(`${arg} requires a value`);
        values.set(arg, value);
      }
    }
    if (!mode) return yield* fail("Specify exactly one of --preview or --apply");
    const required = (name: string) => {
      const value = values.get(name);
      return value === undefined ? Effect.fail(fail(`${name} is required`)) : Effect.succeed(value);
    };
    const requiredValues = new Map<string, string>();
    for (const name of LEGACY_IMPORT_ARGS.filter(name => !OPTIONAL_LEGACY_IMPORT_ARGS.includes(name))) requiredValues.set(name, yield* required(name));
    const value = (name: string): string => requiredValues.get(name) ?? "";
    const orchestratorRoot = values.get("--orchestrator-root");
    return { mode, stateDir: resolve(value("--state-dir")), gameId: value("--game-id"),
      worktree: resolve(value("--worktree")), configurationRevision: values.get("--configuration-revision"), orchestratorRoot: orchestratorRoot ? resolve(orchestratorRoot) : undefined,
      reconciliationFile: values.get("--reconciliation-file"), commandId: value("--command-id") };
  });

export function parseLegacyImportArgs(args: string[]): LegacyImportCliOptions {
  return runSync(parseLegacyImportArgsEffect(args));
}

const hasTable = (db: Database, name: string): Effect.Effect<boolean, Rejected> =>
  fromSync(() => Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)));

type VerifiedWorktree = { cycleUuid: unknown; worktree: string; head: string } & (
  | { reconciliation: CutoverReconciliation; originals: ReconciliationOriginals }
  | { reconciliation?: undefined; originals?: undefined }
);

const verifyLegacyWorktree = (db: Database, cycles: Array<Record<string, unknown>>, options: LegacyImportCliOptions, gameDir: string) =>
  Effect.gen(function* () {
    const active = cycles.filter(cycle => ["active", "blocked", "closing"].includes(String(cycle.status)));
    if (active.length > 1) return yield* fail("Multiple legacy owners require reconciliation before import");
    const owner = active[0] ?? cycles.at(-1);
    if (!owner) return yield* fail(`No legacy history for ${options.gameId}`);
    const preparing = yield* fromSync(() => JSON.parse(String(owner.preparing_state_json ?? "{}")));
    const sync = preparing.sync ?? {};
    let expectedPath = [sync.cycleCurrentWorktreePath, sync.cycleWorktreePath, sync.cycle_current_worktree_path, sync.cycle_worktree_path]
      .find(value => typeof value === "string" && value.trim()) as string | undefined;
    if (!expectedPath && owner.active_run_id) {
      const run = yield* fromSync(() => db.query("SELECT game_repo_root FROM runs WHERE id = ? AND game_id = ? AND cycle_uuid = ?").get(String(owner.active_run_id), options.gameId, String(owner.cycle_uuid)) as { game_repo_root: string | null } | null);
      expectedPath = run?.game_repo_root ?? undefined;
    }
    if (!expectedPath) {
      const opened = yield* fromSync(() => db.query("SELECT payload_json FROM game_events WHERE game_id = ? AND subject_id = ? AND event_type = 'cycle.opened' ORDER BY sequence LIMIT 1").get(options.gameId, String(owner.cycle_uuid)) as { payload_json: string } | null);
      const identity = opened ? (yield* fromSync(() => JSON.parse(opened.payload_json))).worktree_identity : null;
      if (typeof identity === "string" && isAbsolute(identity)) expectedPath = identity;
    }
    expectedPath ??= resolve(gameDir, "worktrees", "cycles", String(owner.cycle_uuid), "current");
    if (!isAbsolute(expectedPath)) return yield* fail("Legacy worktree identity must be an absolute persisted path");
    const reconciliation = yield* readReconciliationEffect(options.reconciliationFile);
    if (reconciliation) {
      const originals = yield* verifyReconciliationEffect(db, reconciliation, owner, expectedPath, options.worktree, options.gameId);
      const worktree = yield* fromSync(() => realpathSync(options.worktree));
      const verified: VerifiedWorktree = { cycleUuid: owner.cycle_uuid, worktree, head: reconciliation.observedHead, reconciliation, originals };
      return verified;
    }
    const path = expectedPath;
    if (!existsSync(path) || !existsSync(options.worktree)) return yield* fail(`Legacy worktree does not exist: ${path}`);
    const canonicalPath = yield* fromSync(() => realpathSync(path));
    if ((yield* fromSync(() => realpathSync(options.worktree))) !== canonicalPath) return yield* fail(`Worktree path does not match selected legacy owner: expected ${canonicalPath}`);
    const git = (args: string[]) => Effect.gen(function* () {
      const result = yield* fromSync(() => Bun.spawnSync(["git", "-C", options.worktree, ...args], { stdout: "pipe", stderr: "pipe" }));
      if (result.exitCode !== 0) return yield* fail(`Legacy worktree Git validation failed: ${result.stderr.toString().trim()}`);
      return result.stdout.toString().trim();
    });
    const top = yield* git(["rev-parse", "--show-toplevel"]);
    if ((yield* fromSync(() => realpathSync(top))) !== canonicalPath) return yield* fail("Provided worktree must name the legacy checkout root");
    const head = yield* git(["rev-parse", "HEAD"]);
    if (!owner.head_revision || head !== owner.head_revision) return yield* fail(`Worktree HEAD does not match selected legacy owner: expected ${String(owner.head_revision)}, found ${head}`);
    const verified: VerifiedWorktree = { cycleUuid: owner.cycle_uuid, worktree: canonicalPath, head };
    return verified;
  });

const withDatabase = <A, E>(open: () => Database, use: (db: Database) => Effect.Effect<A, E>): Effect.Effect<A, E | Rejected> =>
  Effect.acquireUseRelease(fromSync(open), use, (db) => Effect.sync(() => db.close()));

/** Opens an existing database read-only. Preview never migrates, replays spools, or creates state. */
export const runLegacyImportEffect = (options: LegacyImportCliOptions) =>
  Effect.gen(function* () {
    const game = yield* resolveGameEffect({ gameId: options.gameId, orchestratorRoot: options.orchestratorRoot });
    const configurationRevision = yield* fromSync(() => gameConfigurationRevision(game));
    if (options.configurationRevision && options.configurationRevision !== configurationRevision) return yield* fail("Configuration revision does not match the current resolved game; preview the import again");
    const dbPath = resolve(options.stateDir, "orchestrator.sqlite");
    if (!existsSync(dbPath)) return yield* fail(`State database does not exist: ${dbPath}`);
    const first = yield* withDatabase(() => new Database(dbPath, { readonly: true }), (snapshot) => Effect.gen(function* () {
      if ((yield* hasTable(snapshot, "historical_harness_imports")) && !(yield* hasTable(snapshot, "cycles"))) {
        const imported = yield* fromSync(() => snapshot.query("SELECT command_id,checkpoint_json FROM historical_harness_imports WHERE game_id = ?").get(options.gameId) as { command_id: string; checkpoint_json: string } | null);
        const current = yield* fromSync(() => snapshot.query("SELECT state_json FROM harness_state WHERE game_id = ?").get(options.gameId) as { state_json: string } | null);
        if (!imported || !current) return yield* fail(`No imported harness owner for ${options.gameId}`);
        const prior = (yield* fromSync(() => JSON.parse(imported.checkpoint_json))).input;
        if (imported.command_id !== options.commandId || prior.worktree !== options.worktree || prior.configurationRevision !== configurationRevision) return yield* fail("Cutover is already complete with different import arguments");
        const reconciliation = yield* readReconciliationEffect(options.reconciliationFile);
        const priorReconciliation = (yield* hasTable(snapshot, "historical_cutover_reconciliations")) ? yield* fromSync(() => snapshot.query("SELECT evidence_json FROM historical_cutover_reconciliations WHERE command_id=?").get(options.commandId) as { evidence_json: string } | null) : null;
        const priorPlan = priorReconciliation ? (yield* fromSync(() => JSON.parse(priorReconciliation.evidence_json))).plan : null;
        if (JSON.stringify(reconciliation ?? null) !== JSON.stringify(priorPlan)) return yield* fail("Cutover is already complete with different reconciliation evidence");
        const state = yield* fromSync(() => JSON.parse(current.state_json));
        const verification = yield* fromSync(() => databaseFingerprints(snapshot));
        const done: Record<string, unknown> = { mode: options.mode, alreadyMigrated: true, state, verification };
        return { kind: "done", done } as const;
      }
      const hasCycles = yield* hasTable(snapshot, "cycles");
      const cycles = (hasCycles
        ? yield* fromSync(() => snapshot.query("SELECT * FROM cycles WHERE game_id = ? ORDER BY created_at, id").all(options.gameId)) : []) as Array<Record<string, unknown>>;
      const timeline = (yield* hasTable(snapshot, "cycle_timeline_entries")) && hasCycles
        ? yield* fromSync(() => snapshot.query("SELECT count(*) AS entries FROM cycle_timeline_entries t JOIN cycles c ON c.cycle_uuid = t.cycle_uuid WHERE c.game_id = ?").get(options.gameId)) : { entries: 0 };
      const lease = (yield* hasTable(snapshot, "dispatch_state"))
        ? yield* fromSync(() => snapshot.query("SELECT active_workflow_json FROM dispatch_state WHERE game_id = ?").get(options.gameId)) : null;
      const upstreamAnchors = (yield* hasTable(snapshot, "game_upstream_anchors"))
        ? yield* fromSync(() => snapshot.query("SELECT * FROM game_upstream_anchors WHERE game_id = ?").all(options.gameId)) : [];
      const canonicalState = (yield* fromSync(() => snapshot.query("SELECT name FROM pragma_table_info('harness_state') WHERE name='state_json'").get()))
        ? yield* fromSync(() => snapshot.query("SELECT state_json FROM harness_state WHERE game_id = ?").get(options.gameId)) : null;
      const worktreeIdentity = yield* verifyLegacyWorktree(snapshot, cycles, options, game.gameDir);
      const inventory: Record<string, unknown> = { worktreeIdentity, mode: options.mode, dbPath, gameId: options.gameId, worktree: options.worktree,
        configurationRevision, commandId: options.commandId, cycles, timeline, lease, upstreamAnchors, state: canonicalState };
      if (options.mode === "preview") return { kind: "done", done: inventory } as const;
      // SQLite includes committed WAL pages in this consistent standalone snapshot.
      // This must precede opening a writable connection or applying schema migrations.
      const backupPath = `${dbPath}.before-legacy-import-${randomUUID()}.sqlite`;
      yield* fromSync(() => snapshot.query("VACUUM INTO ?").run(backupPath));
      return { kind: "apply", inventory, backupPath } as const;
    }));
    if (first.kind === "done") return first.done;
    const { inventory, backupPath } = first;
    return yield* tryCatch(
      withDatabase(() => new Database(dbPath, { readwrite: true }), (db) => Effect.gen(function* () {
        // Recheck after obtaining the writable handle and before any schema or ownership write.
        yield* fromSync(() => configureConnection(db));
        const result = yield* immediateTransactionEffect(db, Effect.gen(function* () {
          const legacyCycles = yield* fromSync(() => db.query("SELECT * FROM cycles WHERE game_id = ? ORDER BY created_at, id").all(options.gameId) as Array<Record<string, unknown>>);
          const verified = yield* verifyLegacyWorktree(db, legacyCycles, options, game.gameDir);
          const applied = yield* fromSync(() => new Set((db.query("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(row => row.version)));
          for (const migration of storageMigrations.filter(migration => migration.version < 7)) {
            if (applied.has(migration.version)) continue;
            yield* migration.upEffect(db);
            yield* fromSync(() => db.query("INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)").run(migration.version, migration.name, new Date().toISOString()));
          }
          const reconciliationEvents = verified.reconciliation ? yield* applyReconciliationEffect(db, verified.reconciliation, options.commandId, verified.originals) : undefined;
          let state = yield* importLegacyHarnessEffect(db, { gameId: options.gameId, worktree: options.worktree,
            configurationRevision, commandId: options.commandId, reconciledHead: verified.reconciliation?.observedHead });
          if (verified.reconciliation) state = yield* transitionHarnessStateEffect(db, {
            gameId: options.gameId, commandId: `${options.commandId}:reconciliation`, expectedRevision: state.identity.revision, patch: {},
            boundary: { eventId: `${options.commandId}:reconciliation`, kind: "legacy", outcome: "ownership_reconciled", syncId: verified.reconciliation.syncId,
              source: { prior_head: verified.reconciliation.storedHead, resulting_head: verified.reconciliation.observedHead },
              evidence: { ...verified.reconciliation, ...reconciliationEvents } },
          });
          yield* runStorageMigrationsEffect(db);
          const verification = yield* fromSync(() => databaseFingerprints(db));
          return { state, reconciliationEvents, verification };
        }));
        const output: Record<string, unknown> = { ...inventory, backupPath, ...result };
        return output;
      })),
      (cause) => Effect.fail(new LegacyCutoverError({
        message: `Legacy import failed. Pre-migration recovery database: ${backupPath}. ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      })),
    );
  });

/** Opens an existing database read-only. Preview never migrates, replays spools, or creates state. */
export function runLegacyImport(options: LegacyImportCliOptions): Record<string, unknown> {
  return runSync(runLegacyImportEffect(options));
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(runLegacyImport(parseLegacyImportArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
