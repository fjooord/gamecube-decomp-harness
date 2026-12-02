// Read-only access to harness history (plan §6.9, §11 item 20). History lives
// under `<source-root>/games/<game>/runtime/`, which is git-ignored, so every
// command that reads it takes an explicit `--source-root` and never writes
// there: files are read through read-only handles, and `orchestrator.sqlite`
// is opened read-only and immutable, so SQLite takes no locks and never
// touches the `-shm`/`-wal` files. A database with an unflushed WAL cannot be
// read immutably; it is snapshotted (database + WAL, read-only copies) into a
// temp directory and read there.
import { Database } from "bun:sqlite";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fromSync, runSync, type Rejected } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** History is missing or out of reach, or an output would land inside it. */
export class SourceRootError extends Data.TaggedError("SourceRootError")<{ readonly message: string }> {}

const sourceError = (message: string) => new SourceRootError({ message });

/** The checkout root the history recorded in absolute paths before the move to `~/workspace`. */
export const LEGACY_HARNESS_ROOT = "/Users/Ford/Github Repos/Codecaine/gamecube-decomp-harness/";

export interface ReadOnlySqlite {
  db: Database;
  close(): void;
}

function sqliteUri(path: string, params: string): string {
  return `file:${path.split("/").map(encodeURIComponent).join("/")}?${params}`;
}

/** Opens a SQLite file without any write to it or its sidecar files. */
export function openSqliteReadOnly(path: string): ReadOnlySqlite {
  return runSync(openSqliteReadOnlyEffect(path));
}

export const openSqliteReadOnlyEffect = (path: string): Effect.Effect<ReadOnlySqlite, SourceRootError | Rejected> => Effect.gen(function* () {
  if (!existsSync(path)) return yield* sourceError(`SQLite database not found: ${path}`);
  return yield* fromSync((): ReadOnlySqlite => {
    const wal = `${path}-wal`;
    if (!existsSync(wal) || statSync(wal).size === 0) {
      const db = new Database(sqliteUri(path, "mode=ro&immutable=1"), { readonly: true });
      return { db, close: () => db.close() };
    }
    const snapshotDir = mkdtempSync(join(tmpdir(), "advisory-calibration-db-"));
    const copy = join(snapshotDir, "snapshot.sqlite");
    copyFileSync(path, copy);
    copyFileSync(wal, `${copy}-wal`);
    const db = new Database(copy, { readonly: true });
    return {
      db,
      close: () => {
        db.close();
        rmSync(snapshotDir, { recursive: true, force: true });
      },
    };
  });
});

export interface SourceRoot {
  /** Absolute source root. */
  root: string;
  game: string;
  runtimeDir: string;
  stateDir: string;
  runsDir: string;
  orchestratorDbPath: string;
  /** Root-relative form of a recorded path (legacy or current root, legacy `games/<g>/state/` layout mapped to `runtime/state/`); null outside the root. */
  relative(recorded: string): string | null;
  /** The recorded path under this source root; null outside the root. */
  rebase(recorded: string): string | null;
  /** File text through a read-only handle; null when missing. Throws for paths outside the root. */
  readText(path: string): string | null;
  /** The orchestrator store, read-only (caller closes). */
  openOrchestratorDb(): ReadOnlySqlite;
}

export function openSourceRoot(dir: string, game: string): SourceRoot {
  return runSync(openSourceRootEffect(dir, game));
}

export const openSourceRootEffect = (dir: string, game: string): Effect.Effect<SourceRoot, SourceRootError> => Effect.gen(function* () {
  if (!dir) return yield* sourceError("--source-root is required (no default: history is never read from the working tree)");
  if (!/^[A-Za-z0-9_-]+$/.test(game)) return yield* sourceError(`invalid --game ${game}`);
  const root = resolve(dir);
  const runtimeDir = join(root, "games", game, "runtime");
  const stateDir = join(runtimeDir, "state");
  if (!existsSync(stateDir)) return yield* sourceError(`no history under --source-root: ${stateDir} does not exist`);
  const legacyState = `games/${game}/state/`;
  const currentState = `games/${game}/runtime/state/`;
  const toRelative = (recorded: string): string | null => {
    let rel: string | null = null;
    if (recorded.startsWith(LEGACY_HARNESS_ROOT)) rel = recorded.slice(LEGACY_HARNESS_ROOT.length);
    else if (recorded.startsWith(`${root}${sep}`)) rel = recorded.slice(root.length + 1);
    else if (!isAbsolute(recorded)) rel = recorded;
    if (rel === null || rel.split("/").includes("..")) return null;
    return rel.startsWith(legacyState) ? currentState + rel.slice(legacyState.length) : rel;
  };
  const inside = (path: string): boolean => {
    const rel = relative(root, resolve(path));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  const readTextEffect = (path: string): Effect.Effect<string | null, SourceRootError | Rejected> => Effect.gen(function* () {
    if (!inside(path)) return yield* sourceError(`refusing to read outside --source-root: ${path}`);
    return yield* fromSync(() => {
      if (!existsSync(path) || !statSync(path).isFile()) return null;
      const fd = openSync(path, "r");
      try {
        return readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
    });
  });
  const sourceRoot: SourceRoot = {
    root,
    game,
    runtimeDir,
    stateDir,
    runsDir: join(stateDir, "runs"),
    orchestratorDbPath: join(stateDir, "orchestrator.sqlite"),
    relative: toRelative,
    rebase(recorded) {
      const rel = toRelative(recorded);
      return rel === null ? null : join(root, rel);
    },
    readText(path) {
      return runSync(readTextEffect(path));
    },
    openOrchestratorDb: () => openSqliteReadOnly(join(stateDir, "orchestrator.sqlite")),
  };
  return sourceRoot;
});

/**
 * Where a path really lands: symlinks followed at every level, including a
 * final symlink (dangling or not) and the not-yet-created tail, which is
 * resolved against its nearest existing ancestor.
 */
export function canonicalTarget(path: string, depth = 0): string {
  return runSync(canonicalTargetEffect(path, depth));
}

export const canonicalTargetEffect = (path: string, depth = 0): Effect.Effect<string, SourceRootError | Rejected> => Effect.gen(function* () {
  const absolute = resolve(path);
  if (depth > 40) return yield* sourceError(`too many symbolic links resolving ${path}`);
  const link = yield* Effect.option(fromSync(() => lstatSync(absolute).isSymbolicLink()));
  if (link._tag === "None") {
    // Missing: canonicalize the parent, keep the name.
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(yield* canonicalTargetEffect(parent, depth + 1), basename(absolute));
  }
  if (!link.value) return yield* fromSync(() => realpathSync(absolute));
  const target = yield* fromSync(() => readlinkSync(absolute));
  return yield* canonicalTargetEffect(resolve(dirname(absolute), target), depth + 1);
});

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Refuses an output that would land inside the history (or contain it), with
 * every symlink resolved on both sides: an output directory or file linked
 * into the source, or a source root reached through a link, is caught the same
 * as a plain path. Checked before anything is read or written.
 */
export function assertOutputOutsideSource(outputs: readonly string[], source: Pick<SourceRoot, "root">, what: string): void {
  runSync(assertOutputOutsideSourceEffect(outputs, source, what));
}

export const assertOutputOutsideSourceEffect = (
  outputs: readonly string[],
  source: Pick<SourceRoot, "root">,
  what: string,
): Effect.Effect<void, SourceRootError | Rejected> => Effect.gen(function* () {
  const roots = [...new Set([resolve(source.root), yield* canonicalTargetEffect(source.root)])];
  for (const output of outputs) {
    const targets = [...new Set([resolve(output), yield* canonicalTargetEffect(output)])];
    for (const target of targets) {
      for (const root of roots) {
        if (within(target, root) || within(root, target)) {
          return yield* sourceError(`${what}: ${output} is inside --source-root ${source.root} (or contains it) once symlinks are resolved; history is read-only`);
        }
      }
    }
  }
});
