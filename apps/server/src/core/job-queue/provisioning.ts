import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { defaultToolpackId, packageRoot, toolpackRoot } from "@server/core/knowledge/paths.js";
import type { StateStore } from "@server/core/orchestrator-state";
import { runCommand } from "@server/infrastructure/shell";
import {
  emitSandboxCreatedEvent,
  emitSandboxDeletedEvent,
  type SandboxCreatedEventInput,
} from "./sandbox-events.js";
import type { SandboxHandle, SandboxProvider, SandboxResourceClass } from "./sandbox.js";
import { Config, Console, Data, Deferred, Effect, Option, Result, Schema } from "effect"
import { fromPromise, fromSync, type Rejected, runPromise, withEnv } from "@server/core/shared/run"

export const WorkerReportArtifactSource = Schema.Struct({
  relativePath: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String)
})
export type WorkerReportArtifactSource = typeof WorkerReportArtifactSource.Type
export const ProvisionCommandResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type ProvisionCommandResult = typeof ProvisionCommandResult.Type
export type ProvisionCommandRunner = (cwd: string, command: string[], options?: { timeoutMs?: number }) => Promise<ProvisionCommandResult>;

const SETUP_TIMEOUT_MS = 20 * 60 * 1000;
const TOOLPACK_SETUP_TIMEOUT_MS = 180_000;
const SANDBOX_BUNDLE_PATH = "/tmp/melee-claim-seed.bundle";

/** A provisioning step failed: a command exited nonzero, a path left its root, or a revision is missing. */
export class SandboxProvisionError extends Data.TaggedError("SandboxProvisionError")<{ readonly message: string; readonly cause?: unknown }> {}

/** What a provisioning step can fail with: its own error, or a rejection of the sandbox, the runner or the file system. */
type ProvisionFailure = SandboxProvisionError | Rejected;

/** Env values for the provisioning knobs; absent, they come from the process environment through Config. */
export type ProvisionEnv = Record<string, string | undefined>;

/** Runs a provisioning Effect for a Promise caller, with `env` as its Config source when given. */
const runProvision = <A, E>(effect: Effect.Effect<A, E>, env: ProvisionEnv | undefined): Promise<A> =>
  runPromise(env === undefined ? effect : effect.pipe(withEnv(env)));

const defaultRunner: ProvisionCommandRunner = (cwd, command, options) => runCommand(cwd, command, options);
const outputTail = (text: string, maxChars = 2000) => text.length <= maxChars ? text : text.slice(-maxChars);
const failed = (message: string) => new SandboxProvisionError({ message });

/** Deletes a host temp tree; a failure to delete is not the caller's failure. */
const removeTree = (path: string): Effect.Effect<void> =>
  Effect.ignore(fromPromise(() => rm(path, { recursive: true, force: true })));

function excludedToolpackPath(path: string): boolean {
  const normalized = path.split(posix.sep).join("/");
  const segments = normalized.split("/");
  return normalized === "_impl/gamecube/mwcc_debug"
    || normalized.startsWith("_impl/gamecube/mwcc_debug/")
    || normalized === "_impl/gamecube/sandbox-image"
    || normalized.startsWith("_impl/gamecube/sandbox-image/")
    || segments.includes("tests")
    || segments.includes("__pycache__")
    || normalized.endsWith(".pyc");
}

const payloadFiles = (root: string, directory = root): Effect.Effect<string[], Rejected> => Effect.gen(function* () {
  const entries = yield* fromPromise(() => readdir(directory, { withFileTypes: true }));
  const files: string[] = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...yield* payloadFiles(root, path));
    else if (entry.isFile()) files.push(`./${relative(root, path).split(posix.sep).join("/")}`);
  }
  return files;
});

const toolpackContentStamp = (payloadRoot: string): Effect.Effect<string, Rejected> => Effect.gen(function* () {
  const files = (yield* payloadFiles(payloadRoot)).filter((file) => file !== "./.ready");
  files.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  let listing = "";
  for (const file of files) {
    const content = yield* fromPromise(() => readFile(resolve(payloadRoot, file.slice(2))));
    listing += `${createHash("sha256").update(content).digest("hex")}  ${file}\n`;
  }
  return createHash("sha256").update(listing).digest("hex");
});

/** One stamped payload file: its payload-relative path and the host file holding its bytes. */
const StampedFile = Schema.Struct({
  relativePath: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String),
  size: Schema.mutableKey(Schema.Number),
  mtimeMs: Schema.mutableKey(Schema.Number),
  /** Changes on every content write, even one that restores the mtime. */
  ctimeMs: Schema.mutableKey(Schema.Number),
  ino: Schema.mutableKey(Schema.Number),
  dev: Schema.mutableKey(Schema.Number)
})
type StampedFile = typeof StampedFile.Type

function stampedFile(relativePath: string, sourcePath: string, info: { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number }): StampedFile {
  return { relativePath, sourcePath, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev };
}

/**
 * The `.ready` stamp over host files, byte-identical to `toolpackContentStamp`
 * (and `sandbox-image/build_image_bundle.sh`): sha256 of the sorted
 * `<sha256>  ./<path>` listing.
 */
const stampedFilesContentStamp = (files: StampedFile[]): Effect.Effect<string, Rejected> => Effect.gen(function* () {
  const sorted = files
    .map((file) => ({ name: `./${file.relativePath}`, sourcePath: file.sourcePath }))
    .sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
  let listing = "";
  for (const file of sorted) {
    const content = yield* fromPromise(() => readFile(file.sourcePath));
    listing += `${createHash("sha256").update(content).digest("hex")}  ${file.name}\n`;
  }
  return createHash("sha256").update(listing).digest("hex");
});

/**
 * Cheap change detector for a stamped tree, no file contents: per file its
 * path, size, mtime, ctime and identity (inode, device). A write that keeps
 * the size and restores the mtime still moves the ctime; a replaced file has
 * a new inode.
 */
function stampedFilesFingerprint(files: StampedFile[]): string {
  const rows = files
    .map((file) => [file.relativePath, file.size, file.mtimeMs, file.ctimeMs, file.ino, file.dev, file.sourcePath].join("\0"))
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

/** In-process stamp memo: a tree whose listing fingerprint is unchanged is not hashed again. */
const stampMemo = new Map<string, { fingerprint: string; stamp: string }>();

const memoizedContentStamp = (key: string, files: StampedFile[]): Effect.Effect<string, Rejected> => Effect.gen(function* () {
  const fingerprint = stampedFilesFingerprint(files);
  const cached = stampMemo.get(key);
  if (cached?.fingerprint === fingerprint) return cached.stamp;
  const stamp = yield* stampedFilesContentStamp(files);
  stampMemo.set(key, { fingerprint, stamp });
  return stamp;
});

/** The toolpack's payload files as `ensureSandboxToolpack` copies them (same exclusions, regular files only). */
const hostToolpackFiles = (root: string, directory = root): Effect.Effect<StampedFile[], Rejected> => Effect.gen(function* () {
  const files: StampedFile[] = [];
  for (const entry of yield* fromPromise(() => readdir(directory, { withFileTypes: true }))) {
    const path = resolve(directory, entry.name);
    const relativePath = relative(root, path).split(sep).join("/");
    if (excludedToolpackPath(relativePath)) continue;
    if (entry.isDirectory()) files.push(...yield* hostToolpackFiles(root, path));
    else if (entry.isFile() && relativePath !== ".ready") {
      const info = yield* fromPromise(() => stat(path));
      files.push(stampedFile(relativePath, path, info));
    }
  }
  return files;
});

/** One sandbox command; a nonzero exit fails with `<label> failed (<code>): <output tail>`. */
const checkedExec = (
  sandbox: SandboxHandle,
  command: string[],
  opts: { cwd?: string; timeoutMs: number },
  label: string,
): Effect.Effect<void, ProvisionFailure> =>
  fromPromise(() => sandbox.exec(command, opts)).pipe(Effect.flatMap((result) => result.exitCode === 0
    ? Effect.void
    : Effect.fail(failed(`${label} failed (${result.exitCode}): ${outputTail(result.stderr || result.stdout)}`))));

const checkedToolpackExec = (sandbox: SandboxHandle, command: string[], label: string) =>
  checkedExec(sandbox, command, { timeoutMs: TOOLPACK_SETUP_TIMEOUT_MS }, label);

/** True when the remote stamp file holds `stamp`; an unreadable file is no match. */
const remoteStampMatches = (sandbox: SandboxHandle, path: string, stamp: string): Effect.Effect<boolean> =>
  fromPromise(() => sandbox.readFile(path)).pipe(
    Effect.map((content) => content.trim() === stamp),
    Effect.orElseSucceed(() => false),
  );

/** A host command through the default runner; a nonzero exit fails with `<label> failed (<code>): <output tail>`. */
const checkedHostTar = (cwd: string, command: string[], label: string): Effect.Effect<void, ProvisionFailure> =>
  fromPromise(() => runCommand(cwd, command, { timeoutMs: TOOLPACK_SETUP_TIMEOUT_MS })).pipe(Effect.flatMap((result) => result.exitCode === 0
    ? Effect.void
    : Effect.fail(failed(`${label} failed (${result.exitCode}): ${outputTail(result.stderr || result.stdout)}`))));

/** Packs into a fresh temp dir; the dir is deleted when packing fails. */
const inTempDir = <A>(prefix: string, packInto: (tempRoot: string) => Effect.Effect<A, ProvisionFailure>): Effect.Effect<A, ProvisionFailure> =>
  fromPromise(() => mkdtemp(resolve(tmpdir(), prefix))).pipe(
    Effect.flatMap((tempRoot) => packInto(tempRoot).pipe(Effect.onError(() => removeTree(tempRoot)))),
  );

const packToolpackTar = (hostToolpackRoot: string, toolpackId: string): Effect.Effect<PackedTar, ProvisionFailure> =>
  inTempDir("sandbox-toolpack-", (tempRoot) => Effect.gen(function* () {
    const payloadRoot = resolve(tempRoot, "payload");
    const payloadToolpackRoot = resolve(payloadRoot, "toolpacks", toolpackId);
    yield* fromPromise(() => cp(hostToolpackRoot, payloadToolpackRoot, {
      recursive: true,
      filter: (source) => {
        const path = relative(hostToolpackRoot, source).split(posix.sep).join("/");
        return path === "" || !excludedToolpackPath(path);
      },
    }));
    // The stamp written is the uploaded copy's own, so a tree edited mid-sync never claims the newer content.
    const stamp = yield* toolpackContentStamp(payloadToolpackRoot);

    const tarPath = resolve(tempRoot, `toolpack-${toolpackId}.tar`);
    yield* checkedHostTar(payloadRoot, [
      "tar",
      "-cf",
      tarPath,
      `--exclude=toolpacks/${toolpackId}/_impl/gamecube/mwcc_debug`,
      `--exclude=toolpacks/${toolpackId}/_impl/gamecube/sandbox-image`,
      "--exclude=*/tests",
      "--exclude=*/tests/*",
      "--exclude=*/__pycache__",
      "--exclude=*/__pycache__/*",
      "--exclude=*.pyc",
      "toolpacks",
    ], "sandbox toolpack archive creation");
    // Only the tar is kept for reuse; the copied tree goes now.
    yield* fromPromise(() => rm(payloadRoot, { recursive: true, force: true }));
    return { dir: tempRoot, tarPath, stamp };
  }));

/** Env override for how long an unused packed toolpack or QA asset tar is kept for reuse (default 10 min). */
export const SANDBOX_TOOLPACK_TAR_TTL_ENV = "ORCH_SANDBOX_TOOLPACK_TAR_TTL_MS";
const DEFAULT_TOOLPACK_TAR_TTL_MS = 10 * 60_000;
/** Packed tars kept at once per kind (one per content stamp); the least recently used idle one goes first. */
const MAX_SHARED_TARS_PER_KIND = 2;

/** What a shared tar holds; each kind has its own bound. */
const SharedTarKind = Schema.Literals(["toolpack", "qa", "tool-data"])
type SharedTarKind = typeof SharedTarKind.Type

/** A packed tar and the stamp of exactly the tree it holds. */
const PackedTar = Schema.Struct({
  dir: Schema.mutableKey(Schema.String),
  tarPath: Schema.mutableKey(Schema.String),
  stamp: Schema.mutableKey(Schema.String)
})
type PackedTar = typeof PackedTar.Type

interface SharedTar {
  kind: SharedTarKind;
  /** Completed by the one pack every user of this key waits for. */
  ready: Deferred.Deferred<PackedTar, ProvisionFailure>;
  users: number;
  lastUsed: number;
  expiry?: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Sync tars shared by every provision of a drifted sandbox: one pack per
 * (kind, host root, content stamp), so 200 sandboxes on a stale image upload
 * one tar instead of copying and packing the tree 200 times. Concurrent
 * provisions await the same in-flight pack; an idle tar is kept for a TTL and
 * each kind holds at most `MAX_SHARED_TARS_PER_KIND` idle ones. A failed pack
 * is never reused, and neither is a pack whose own stamp differs from the
 * stamp it is keyed by (the tree changed between the probe and the copy): its
 * users upload it with its own stamp, and it is deleted after them.
 */
const sharedTars = new Map<string, SharedTar>();

/** Forgets the entry and deletes its tar once its pack is done; a failed pack has nothing to delete. */
const deleteSharedTar = (key: string, entry: SharedTar): Effect.Effect<void> => Effect.gen(function* () {
  if (sharedTars.get(key) === entry) sharedTars.delete(key);
  if (entry.expiry) clearTimeout(entry.expiry);
  const packed = yield* Effect.result(Deferred.await(entry.ready));
  if (Result.isSuccess(packed)) yield* removeTree(packed.success.dir);
});

/** Deletes the least recently used idle tars of `kind` beyond the bound, without waiting for them. */
const evictIdleSharedTars = (kind: SharedTarKind): Effect.Effect<void> => Effect.gen(function* () {
  const ofKind = [...sharedTars.entries()].filter(([, entry]) => entry.kind === kind);
  const idle = ofKind.filter(([, entry]) => entry.users === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  let excess = ofKind.length - MAX_SHARED_TARS_PER_KIND;
  for (const [key, entry] of idle) {
    if (excess <= 0) break;
    yield* Effect.forkDetach(deleteSharedTar(key, entry));
    excess -= 1;
  }
});

/** An env count: the value when it is a finite number at least `min`, else `fallback`. */
const envCount = (name: string, fallback: number, min: number): Effect.Effect<number> =>
  Config.option(Config.String(name)).pipe(
    Effect.map((raw) => {
      const value = Number(Option.getOrUndefined(raw));
      return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    }),
    Effect.orElseSucceed(() => fallback),
  );

/** `expectedStamp` is the host stamp the key was computed from; only a pack holding exactly it is kept for reuse. */
const withSharedTar = <T>(
  kind: SharedTarKind,
  identity: string[],
  expectedStamp: string,
  pack: Effect.Effect<PackedTar, ProvisionFailure>,
  use: (packed: PackedTar) => Effect.Effect<T, ProvisionFailure>,
): Effect.Effect<T, ProvisionFailure> => Effect.gen(function* () {
  const key = JSON.stringify([kind, ...identity, expectedStamp]);
  let entry = sharedTars.get(key);
  if (entry) {
    entry.users += 1;
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.expiry = undefined;
  } else {
    const created: SharedTar = { kind, ready: yield* Deferred.make<PackedTar, ProvisionFailure>(), users: 1, lastUsed: Date.now() };
    sharedTars.set(key, created);
    const forget = Effect.sync(() => {
      if (sharedTars.get(key) === created) sharedTars.delete(key);
    });
    yield* Effect.forkDetach(pack.pipe(
      Effect.tap((packed) => packed.stamp === expectedStamp ? Effect.void : forget),
      Effect.tapError(() => forget),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(created.ready, exit)),
    ));
    entry = created;
    yield* evictIdleSharedTars(kind);
  }
  const active = entry;
  const release = Effect.gen(function* () {
    active.users -= 1;
    active.lastUsed = Date.now();
    if (active.users !== 0) return;
    const ttlMs = yield* envCount(SANDBOX_TOOLPACK_TAR_TTL_ENV, DEFAULT_TOOLPACK_TAR_TTL_MS, 0);
    if (ttlMs === 0 || sharedTars.get(key) !== active) {
      yield* deleteSharedTar(key, active);
      return;
    }
    active.expiry = setTimeout(() => {
      // A timer callback, outside any Effect: the delete runs on its own.
      if (active.users === 0) void runPromise(deleteSharedTar(key, active));
    }, ttlMs);
    active.expiry.unref?.();
    // Concurrent packs of distinct stamps all join while busy; the bound holds once they go idle.
    yield* evictIdleSharedTars(kind);
  });
  return yield* Deferred.await(active.ready).pipe(Effect.flatMap(use), Effect.ensuring(release));
});

function sharedTarCount(kind: SharedTarKind): number {
  return [...sharedTars.values()].filter((entry) => entry.kind === kind).length;
}

/** Packed toolpack tars currently cached (tests and the load-test report). */
export function sharedToolpackTarCount(): number {
  return sharedTarCount("toolpack");
}

/** Packed QA asset tars currently cached (tests and the load-test report). */
export function sharedQaAssetTarCount(): number {
  return sharedTarCount("qa");
}

const ensureSandboxToolpackEffect = (
  sandbox: SandboxHandle,
  params: { hostToolpackRoot: string; toolpackId: string },
): Effect.Effect<void, ProvisionFailure> => Effect.gen(function* () {
  const remoteToolpackRoot = `/opt/toolpacks/${params.toolpackId}`;
  const readyPath = `${remoteToolpackRoot}/.ready`;
  // A baked or already-synced toolpack costs one listing and one readFile.
  const hostStamp = yield* memoizedContentStamp(
    `toolpack:${resolve(params.hostToolpackRoot)}`,
    yield* hostToolpackFiles(resolve(params.hostToolpackRoot)),
  );
  if (yield* remoteStampMatches(sandbox, readyPath, hostStamp)) return;
  const hostRoot = resolve(params.hostToolpackRoot);
  const pack = packToolpackTar(params.hostToolpackRoot, params.toolpackId);
  yield* withSharedTar("toolpack", [hostRoot, params.toolpackId], hostStamp, pack, ({ tarPath, stamp }) => Effect.gen(function* () {
    const remoteTarPath = `/tmp/toolpack-${params.toolpackId}.tar`;
    yield* fromPromise(() => sandbox.uploadFile(tarPath, remoteTarPath));
    yield* checkedToolpackExec(
      sandbox,
      [
        "bash",
        "-lc",
        // The archive goes with the extraction (one command, not two).
        'rm -rf "$1" && mkdir -p /opt/toolpacks && tar -xf "$2" -C /opt && rm -f "$2"',
        "--",
        remoteToolpackRoot,
        remoteTarPath,
      ],
      "sandbox toolpack extraction",
    );
    yield* fromPromise(() => sandbox.writeFile(readyPath, `${stamp}\n`));
  }));
});

export function ensureSandboxToolpack(
  sandbox: SandboxHandle,
  params: { hostToolpackRoot: string; toolpackId: string; env?: ProvisionEnv },
): Promise<void> {
  return runProvision(ensureSandboxToolpackEffect(sandbox, params), params.env);
}

/** Orchestrator-relative root the QA lint (`scan_diff.py`) reads its policy assets from in a worker sandbox. */
export const SANDBOX_QA_ROOT = "/opt/build-orchestrator";
/** Written last by `ensureSandboxQaAssets`: the content stamp of the synced QA assets. */
export const SANDBOX_QA_STAMP_PATH = "/opt/build-orchestrator/.qa-ready";

// validation/qa/scan-diff.ts GLOBAL_STANDARDS_SLICES_RELATIVE_PATH (not imported: scan-diff imports this module).
const QA_GLOBAL_STANDARDS_PATH = "knowledge/global/sources/injectable/decomp_standards/standards";
const QA_GAME_STANDARDS_PATH = "knowledge/sources/injectable/decomp_standards/standards";
const QA_BANNED_PATTERNS_PATH = "knowledge/sources/injectable/banned_patterns/data";

/**
 * Orchestrator-relative QA asset paths, the layout `validation/build/daytona.ts`
 * uploads for a `qa` build task. Banned-pattern data is Melee review-corpus
 * data, so Melee's game.json and banned patterns always travel too.
 */
export function sandboxQaAssetPaths(gameId: string): string[] {
  const paths = [
    QA_GLOBAL_STANDARDS_PATH,
    `games/${gameId}/game.json`,
    `games/${gameId}/config`,
    `games/${gameId}/${QA_GAME_STANDARDS_PATH}`,
    `games/${gameId}/${QA_BANNED_PATTERNS_PATH}`,
    "games/melee/game.json",
    `games/melee/${QA_BANNED_PATTERNS_PATH}`,
  ];
  return [...new Set(paths)];
}

function excludedQaAssetName(name: string): boolean {
  return name.endsWith(".env") || name === "local.env" || name === "__pycache__" || name.endsWith(".pyc");
}

function withinRoot(root: string, path: string): boolean {
  const value = relative(root, path);
  return value === "" || (!!value && !isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

/** QA asset files under `localPath`, symlinks inside the orchestrator root dereferenced. */
const collectQaAssetFiles = (realRoot: string, localPath: string, relativePath: string, out: StampedFile[]): Effect.Effect<void, ProvisionFailure> => Effect.gen(function* () {
  let sourcePath = localPath;
  if ((yield* fromPromise(() => lstat(localPath))).isSymbolicLink()) {
    sourcePath = yield* fromPromise(() => realpath(localPath));
    if (!withinRoot(realRoot, sourcePath)) return yield* failed(`Unsupported QA asset symlink: ${relativePath}`);
  }
  const resolvedPath = sourcePath;
  const info = yield* fromPromise(() => stat(resolvedPath));
  if (info.isDirectory()) {
    for (const entry of yield* fromPromise(() => readdir(resolvedPath, { withFileTypes: true }))) {
      if (excludedQaAssetName(entry.name)) continue;
      yield* collectQaAssetFiles(realRoot, resolve(resolvedPath, entry.name), `${relativePath}/${entry.name}`, out);
    }
  } else if (info.isFile()) {
    out.push(stampedFile(relativePath, resolvedPath, info));
  }
});

/**
 * Sync the QA lint's policy assets into the worker sandbox at `SANDBOX_QA_ROOT`
 * as one tar, skipped when the remote `.qa-ready` stamp already matches. A
 * missing optional directory is skipped.
 */
const sandboxQaAssetFiles = (params: { orchestratorRoot: string; gameId: string }): Effect.Effect<{ realRoot: string; files: StampedFile[] }, ProvisionFailure> => Effect.gen(function* () {
  const realRoot = yield* fromPromise(() => realpath(params.orchestratorRoot));
  const files: StampedFile[] = [];
  for (const assetPath of sandboxQaAssetPaths(params.gameId)) {
    const localPath = resolve(params.orchestratorRoot, assetPath);
    if (!existsSync(localPath)) continue;
    yield* collectQaAssetFiles(realRoot, localPath, assetPath, files);
  }
  return { realRoot, files };
});

/**
 * The `.qa-ready` stamp: the toolpack `.ready` scheme over exactly the synced
 * QA files, paths relative to `SANDBOX_QA_ROOT` (sha256 of the bytewise-sorted
 * `<sha256>  ./<path>` listing). An image that bakes the same tree writes the same stamp.
 */
export function sandboxQaAssetsStamp(params: { orchestratorRoot: string; gameId: string }): Promise<string> {
  return runPromise(sandboxQaAssetFiles(params).pipe(
    Effect.flatMap(({ realRoot, files }) => memoizedContentStamp(`qa:${realRoot}:${params.gameId}`, files)),
  ));
}

/** Copies `files` under `stagingRoot` (each must stay inside it) and returns the staged copies. */
const stageFiles = (stagingRoot: string, files: StampedFile[], escapes: (file: StampedFile) => string | null): Effect.Effect<StampedFile[], ProvisionFailure> => Effect.gen(function* () {
  const staged: StampedFile[] = [];
  for (const file of files) {
    const target = resolve(stagingRoot, file.relativePath);
    const escape = escapes(file);
    if (escape !== null && !withinRoot(stagingRoot, target)) return yield* failed(escape);
    yield* fromPromise(() => mkdir(dirname(target), { recursive: true }));
    yield* fromPromise(() => copyFile(file.sourcePath, target));
    staged.push({ ...file, sourcePath: target });
  }
  return staged;
});

/**
 * Stage exactly `files` and pack them as one tar. The stamp is the staged
 * copy's own, so a tree edited mid-pack never claims the newer content.
 */
const packQaAssetTar = (files: StampedFile[]): Effect.Effect<PackedTar, ProvisionFailure> =>
  inTempDir("sandbox-qa-assets-", (tempRoot) => Effect.gen(function* () {
    const stagingRoot = resolve(tempRoot, "payload");
    const staged = yield* stageFiles(stagingRoot, files, () => null);
    const stamp = yield* stampedFilesContentStamp(staged);
    const tarPath = resolve(tempRoot, "qa-assets.tar");
    const topLevel = [...new Set(files.map((file) => file.relativePath.split("/")[0] ?? file.relativePath))].sort();
    yield* checkedHostTar(stagingRoot, ["tar", "-cf", tarPath, ...topLevel], "sandbox QA asset archive creation");
    // Only the tar is kept for reuse; the staged tree goes now.
    yield* fromPromise(() => rm(stagingRoot, { recursive: true, force: true }));
    return { dir: tempRoot, tarPath, stamp };
  }));

const ensureSandboxQaAssetsEffect = (
  sandbox: SandboxHandle,
  params: { orchestratorRoot: string; gameId: string },
): Effect.Effect<void, ProvisionFailure> => Effect.gen(function* () {
  const assetPaths = sandboxQaAssetPaths(params.gameId);
  const { realRoot, files } = yield* sandboxQaAssetFiles(params);
  const hostStamp = yield* memoizedContentStamp(`qa:${realRoot}:${params.gameId}`, files);
  if (yield* remoteStampMatches(sandbox, SANDBOX_QA_STAMP_PATH, hostStamp)) return;

  const remoteTarPath = `/tmp/qa-assets-${params.gameId}.tar`;
  // Replace exactly the asset paths, so a deleted host file does not linger remotely.
  const extract = (tarPresent: boolean) => checkedToolpackExec(
    sandbox,
    [
      "bash",
      "-lc",
      'root="$1"; tar="$2"; shift 2; mkdir -p "$root" && cd "$root" && rm -rf -- "$@" && if [ -f "$tar" ]; then tar -xf "$tar" -C "$root" && rm -f "$tar"; fi',
      "--",
      SANDBOX_QA_ROOT,
      tarPresent ? remoteTarPath : "",
      ...assetPaths,
    ],
    "sandbox QA asset extraction",
  );
  if (files.length === 0) {
    yield* extract(false);
    yield* fromPromise(() => sandbox.writeFile(SANDBOX_QA_STAMP_PATH, `${hostStamp}\n`));
    return;
  }
  // One pack per (root, game, content stamp), shared by every drifted sandbox, like the toolpack tar.
  yield* withSharedTar("qa", [realRoot, params.gameId], hostStamp, packQaAssetTar(files), ({ tarPath, stamp }) => Effect.gen(function* () {
    yield* fromPromise(() => sandbox.uploadFile(tarPath, remoteTarPath));
    yield* extract(true);
    yield* fromPromise(() => sandbox.writeFile(SANDBOX_QA_STAMP_PATH, `${stamp}\n`));
  }));
});

export function ensureSandboxQaAssets(
  sandbox: SandboxHandle,
  params: { orchestratorRoot: string; gameId: string; env?: ProvisionEnv },
): Promise<void> {
  return runProvision(ensureSandboxQaAssetsEffect(sandbox, params), params.env);
}

/** Sandbox root of a tool's shared data (`runWorkspaceToolApi` exports it as ORCH_TOOL_SHARED_DATA_ROOT). */
export function sandboxToolDataRoot(toolId: string): string {
  return `/opt/tool-data/${toolId}`;
}

/** The stamp `ensureSandboxToolData` writes last, inside the tool's data root. */
export function sandboxToolDataStampPath(toolId: string): string {
  return `${sandboxToolDataRoot(toolId)}/.ready`;
}

/** A tool's prebuilt host data (e.g. a search index) the sandbox needs: `files` are relative to `hostRoot`. */
export const SandboxToolDataTree = Schema.Struct({
  toolId: Schema.mutableKey(Schema.String),
  hostRoot: Schema.mutableKey(Schema.String),
  files: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type SandboxToolDataTree = typeof SandboxToolDataTree.Type

const ensureSandboxToolDataEffect = (sandbox: SandboxHandle, tree: SandboxToolDataTree): Effect.Effect<boolean, ProvisionFailure> => Effect.gen(function* () {
  const files: StampedFile[] = [];
  for (const relativePath of tree.files) {
    const sourcePath = resolve(tree.hostRoot, relativePath);
    if (!existsSync(sourcePath)) return false;
    const info = yield* fromPromise(() => stat(sourcePath));
    if (!info.isFile()) return false;
    files.push(stampedFile(relativePath, sourcePath, info));
  }
  const remoteRoot = sandboxToolDataRoot(tree.toolId);
  const stampPath = sandboxToolDataStampPath(tree.toolId);
  const hostRoot = resolve(tree.hostRoot);
  const hostStamp = yield* memoizedContentStamp(`tool-data:${tree.toolId}:${hostRoot}`, files);
  if (yield* remoteStampMatches(sandbox, stampPath, hostStamp)) return true;
  const remoteTarPath = `/tmp/tool-data-${tree.toolId}.tar.gz`;
  // The tree may change after the probe: the tar and its stamp both come from one staged copy.
  yield* withSharedTar("tool-data", [hostRoot, tree.toolId], hostStamp, packToolDataTar(tree, files), ({ tarPath, stamp }) => Effect.gen(function* () {
    yield* fromPromise(() => sandbox.uploadFile(tarPath, remoteTarPath));
    yield* checkedToolpackExec(
      sandbox,
      ["bash", "-lc", 'rm -rf "$1" && mkdir -p "$1" && tar -xzf "$2" -C "$1" && rm -f "$2"', "--", remoteRoot, remoteTarPath],
      `sandbox ${tree.toolId} data extraction`,
    );
    yield* fromPromise(() => sandbox.writeFile(stampPath, `${stamp}\n`));
  }));
  return true;
});

/**
 * Sync a tool's prebuilt data into `/opt/tool-data/<toolId>` as one gzipped
 * tar, skipped when the remote `.ready` stamp matches (the toolpack stamp
 * scheme over exactly `files`, paths relative to the data root, so an image
 * that bakes the same files skips it too). Returns false, uploading nothing,
 * when the host lacks any of the files; the tool then reports its
 * prerequisite missing in the sandbox.
 */
export function ensureSandboxToolData(sandbox: SandboxHandle, tree: SandboxToolDataTree, env?: ProvisionEnv): Promise<boolean> {
  return runProvision(ensureSandboxToolDataEffect(sandbox, tree), env);
}

/** Stage an immutable copy of the tool data, then stamp and archive that copy. */
const packToolDataTar = (tree: SandboxToolDataTree, files: StampedFile[]): Effect.Effect<PackedTar, ProvisionFailure> =>
  inTempDir("sandbox-tool-data-", (tempRoot) => Effect.gen(function* () {
    const stagingRoot = resolve(tempRoot, "payload");
    const staged = yield* stageFiles(stagingRoot, files, (file) => `sandbox ${tree.toolId} data path leaves its root: ${file.relativePath}`);
    const stamp = yield* stampedFilesContentStamp(staged);
    const tarPath = resolve(tempRoot, "tool-data.tar.gz");
    yield* checkedHostTar(stagingRoot, ["tar", "-czf", tarPath, ...tree.files], `sandbox ${tree.toolId} data archive creation`);
    yield* fromPromise(() => rm(stagingRoot, { recursive: true, force: true }));
    return { dir: tempRoot, tarPath, stamp };
  }));

/** Image path of the pinned MWCC compiler source; `<checkout>/../mwcc` links to it. */
export const SANDBOX_COMPILER_SOURCE_ROOT = "/opt/mwcc";

const ensureSandboxCompilerSourceLinkEffect = (sandbox: SandboxHandle, workspaceRoot: string): Effect.Effect<void, ProvisionFailure> =>
  checkedToolpackExec(
    sandbox,
    [
      "bash",
      "-lc",
      'if [ -d "$1" ] && { [ -L "$2" ] || [ ! -e "$2" ]; }; then ln -sfn "$1" "$2"; fi',
      "--",
      SANDBOX_COMPILER_SOURCE_ROOT,
      posix.join(posix.dirname(workspaceRoot), "mwcc"),
    ],
    "sandbox compiler source link",
  );

/**
 * Point `<dirname(workspaceRoot)>/mwcc` at `/opt/mwcc` when the image has it.
 * A no-op on images without `/opt/mwcc`, and it never replaces a real
 * directory. Safe to call again on a resumed sandbox.
 */
export function ensureSandboxCompilerSourceLink(sandbox: SandboxHandle, workspaceRoot: string): Promise<void> {
  return runPromise(ensureSandboxCompilerSourceLinkEffect(sandbox, workspaceRoot));
}

/** A file the server writes into the sandbox checkout after checkout (workspace-relative). */
export const SandboxWorkspaceFile = Schema.Struct({
  relativePath: Schema.mutableKey(Schema.String),
  content: Schema.mutableKey(Schema.String)
})
export type SandboxWorkspaceFile = typeof SandboxWorkspaceFile.Type

function sandboxWorkspacePath(workspaceRoot: string, relativePath: string): Effect.Effect<string, SandboxProvisionError> {
  const parts = relativePath.split("/");
  if (!relativePath || posix.isAbsolute(relativePath) || relativePath.includes("\\") || relativePath.includes("\0")
    || parts.some((part) => !part || part === "." || part === "..")) {
    return Effect.fail(failed(`Sandbox file path must be a non-escaping workspace-relative path: ${relativePath}`));
  }
  return Effect.succeed(posix.join(workspaceRoot, relativePath));
}

/** How the claim's revisions reached the sandbox checkout. */
export const SandboxSeedKind = Schema.Literals(["baked", "thin", "full"])
export type SandboxSeedKind = typeof SandboxSeedKind.Type

export const SandboxSeedResult = Schema.Struct({
  kind: Schema.mutableKey(SandboxSeedKind),
  /** Set when a thin bundle failed `git bundle verify` in the sandbox and a full bundle replaced it. */
  thinFallback: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  /** Required revisions verified in the sandbox (a host-missing one fails provisioning). */
  requiredRevs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  /** Wanted revisions besides the baked HEAD the image already held (baked extras); never bundled or fetched. */
  bakedExtra: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))))
})
export type SandboxSeedResult = typeof SandboxSeedResult.Type

export interface SandboxProvisionLabels extends Record<string, string> {
  game_id: string;
  run_id: string;
  claim_id: string;
  job_id: string;
  job_lease_id: string;
  dispatch_lease_id: string;
  worker_state_id: string;
  trace_id: string;
}

export const ProvisionSandboxWorkspaceResult = Schema.Struct({
  sandboxId: Schema.mutableKey(Schema.String),
  workspaceRoot: Schema.mutableKey(Schema.String),
  /** How the checkout was seeded (for the scale report); absent from test doubles. */
  seed: Schema.mutableKey(Schema.optionalKey(SandboxSeedResult))
})
export type ProvisionSandboxWorkspaceResult = typeof ProvisionSandboxWorkspaceResult.Type

export type SandboxCreatedEventContext = Omit<
  SandboxCreatedEventInput,
  "sandboxId" | "snapshot" | "cpu" | "memoryGiB" | "diskGiB"
>;

const checkedSandboxExec = (sandbox: SandboxHandle, command: string[], workspaceRoot: string, label: string) =>
  checkedExec(sandbox, command, { cwd: workspaceRoot, timeoutMs: SETUP_TIMEOUT_MS }, label);

const SANDBOX_SEED_REF_PREFIX = "refs/decomp-orchestrator/sandbox-seeds";

const FULL_SHA = /^[0-9a-f]{40}$/;
const MAX_HOST_GIT_MEMO = 4_096;

/**
 * Host git answers about full commit ids that never change once definite:
 * whether a commit exists (only "yes" is kept: a later fetch can add it) and
 * whether one commit is an ancestor of another (both "yes" and "no" are kept;
 * the host checkouts are full clones, and on a shallow one a stale "no" only
 * costs a full bundle). Every provision of a ramp asks the same questions, so
 * concurrent provisions share one in-flight command per key and later ones
 * reuse its answer. An answer not kept (an error, a missing commit) is asked
 * again. Kept per runner, so a test double never sees another's answers, and
 * cleared when it reaches `MAX_HOST_GIT_MEMO` keys.
 */
const hostGitMemos = new WeakMap<ProvisionCommandRunner, Map<string, Promise<ProvisionCommandResult>>>();

function memoizedHostGit(
  runner: ProvisionCommandRunner,
  repoRoot: string,
  key: string[],
  command: string[],
  keep: (exitCode: number) => boolean,
): Promise<ProvisionCommandResult> {
  let memo = hostGitMemos.get(runner);
  if (!memo) {
    memo = new Map();
    hostGitMemos.set(runner, memo);
  }
  const memoKey = JSON.stringify([resolve(repoRoot), ...key]);
  const cached = memo.get(memoKey);
  if (cached) return cached;
  if (memo.size >= MAX_HOST_GIT_MEMO) memo.clear();
  const owner = memo;
  const answer = runner(repoRoot, command, { timeoutMs: SETUP_TIMEOUT_MS });
  const forget = () => {
    if (owner.get(memoKey) === answer) owner.delete(memoKey);
  };
  // Registered before any caller awaits `answer`, so an answer not kept is gone before a caller resumes.
  answer.then((result) => { if (!keep(result.exitCode)) forget(); }, forget);
  memo.set(memoKey, answer);
  return answer;
}

/** `git merge-base --is-ancestor`: false when not an ancestor and when either revision is missing on the host. */
const hostIsAncestor = (runner: ProvisionCommandRunner, repoRoot: string, ancestor: string, descendant: string): Effect.Effect<boolean, Rejected> => {
  const command = ["git", "merge-base", "--is-ancestor", ancestor, descendant];
  // Only a definite answer (0: ancestor, 1: not) is kept; an error (e.g. a revision not fetched yet) asks again.
  return fromPromise(() => FULL_SHA.test(ancestor) && FULL_SHA.test(descendant)
    ? memoizedHostGit(runner, repoRoot, ["ancestor", ancestor, descendant], command, (code) => code === 0 || code === 1)
    : runner(repoRoot, command, { timeoutMs: SETUP_TIMEOUT_MS })).pipe(Effect.map((result) => result.exitCode === 0));
};

/** `git rev-parse --verify` of a commit on the host; a present full commit id is asked once per runner. */
const hostCommitPresent = (runner: ProvisionCommandRunner, repoRoot: string, rev: string): Effect.Effect<ProvisionCommandResult, Rejected> => {
  const command = ["git", "rev-parse", "--verify", "--quiet", `${rev}^{commit}`];
  return fromPromise(() => FULL_SHA.test(rev)
    ? memoizedHostGit(runner, repoRoot, ["present", rev], command, (code) => code === 0)
    : runner(repoRoot, command, { timeoutMs: SETUP_TIMEOUT_MS }));
};

/** Env override for how many seed bundles the host packs at once (default 4). */
export const SANDBOX_BUNDLE_CONCURRENCY_ENV = "ORCH_SANDBOX_BUNDLE_CONCURRENCY";
/** Env override for how long an unused packed seed bundle is kept for reuse (default 30 s). */
export const SANDBOX_BUNDLE_TTL_ENV = "ORCH_SANDBOX_BUNDLE_TTL_MS";
const DEFAULT_BUNDLE_CONCURRENCY = 4;
const DEFAULT_BUNDLE_TTL_MS = 30_000;

/** In-process bound on concurrent `git bundle create` packs (each one is a git pack of the repo). */
class PackSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  run<A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.gen({ self: this }, function* () {
      while (this.active >= (yield* envCount(SANDBOX_BUNDLE_CONCURRENCY_ENV, DEFAULT_BUNDLE_CONCURRENCY, 1))) {
        yield* Effect.callback<void>((resume) => { this.waiters.push(() => resume(Effect.void)); });
      }
      this.active += 1;
      return yield* work.pipe(Effect.ensuring(Effect.sync(() => {
        this.active -= 1;
        this.waiters.shift()?.();
      })));
    });
  }
}

const packSemaphore = new PackSemaphore();

const PackedBundle = Schema.Struct({
  dir: Schema.mutableKey(Schema.String),
  path: Schema.mutableKey(Schema.String)
})
type PackedBundle = typeof PackedBundle.Type

interface SharedBundleEntry {
  /** Completed by the one pack every user of this key waits for. */
  ready: Deferred.Deferred<PackedBundle, ProvisionFailure>;
  users: number;
  expiry?: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Packed seed bundles shared by concurrent provisions: one pack per (source
 * repo, revisions, excluded baked rev). Waiters on the same key await the one
 * in-flight pack; a finished bundle stays for reuse while in use and for a
 * short TTL after its last user, then its temp dir is deleted. A failed pack
 * rejects every waiter and is not kept.
 */
const sharedBundles = new Map<string, SharedBundleEntry>();

const deleteSharedBundle = (key: string, entry: SharedBundleEntry): Effect.Effect<void> => Effect.gen(function* () {
  if (sharedBundles.get(key) === entry) sharedBundles.delete(key);
  const bundle = yield* Effect.result(Deferred.await(entry.ready));
  if (Result.isSuccess(bundle)) yield* removeTree(bundle.success.dir);
});

const releaseSharedBundle = (key: string, entry: SharedBundleEntry): Effect.Effect<void> => Effect.gen(function* () {
  entry.users -= 1;
  if (entry.users > 0) return;
  const ttlMs = yield* envCount(SANDBOX_BUNDLE_TTL_ENV, DEFAULT_BUNDLE_TTL_MS, 0);
  if (ttlMs === 0) return yield* deleteSharedBundle(key, entry);
  entry.expiry = setTimeout(() => {
    // A timer callback, outside any Effect: the delete runs on its own.
    if (entry.users === 0) void runPromise(deleteSharedBundle(key, entry));
  }, ttlMs);
  entry.expiry.unref?.();
});

/** A host git command through `runner`; a nonzero exit fails with `<label> failed (<code>): <output tail>`. */
const checkedHostGit = (runner: ProvisionCommandRunner, cwd: string, command: string[], label: string): Effect.Effect<void, ProvisionFailure> =>
  fromPromise(() => runner(cwd, command, { timeoutMs: SETUP_TIMEOUT_MS })).pipe(Effect.flatMap((result) => result.exitCode === 0
    ? Effect.void
    : Effect.fail(failed(`${label} failed (${result.exitCode}): ${outputTail(result.stderr || result.stdout)}`))));

/**
 * Pack `revs` (each advertised as its own temporary ref; git bundles record
 * refs, never raw ids), excluding `exclude`'s history when set. The refs live
 * exactly as long as the pack and are always removed. One pack thread
 * (`pack.threads=1`) and the host semaphore bound its CPU and memory.
 */
const packSeedBundle = (runner: ProvisionCommandRunner, sourceRepoRoot: string, revs: string[], exclude: string | null): Effect.Effect<PackedBundle, ProvisionFailure> =>
  packSemaphore.run(Effect.gen(function* () {
    const dir = yield* fromPromise(() => mkdtemp(resolve(tmpdir(), "melee-sandbox-bundle-")));
    const path = resolve(dir, "claim.bundle");
    const createdRefs: string[] = [];
    const seeded = yield* Effect.result(Effect.gen(function* () {
      for (const rev of revs) {
        const bundleRef = `${SANDBOX_SEED_REF_PREFIX}/${randomUUID()}`;
        yield* checkedHostGit(runner, sourceRepoRoot, ["git", "update-ref", bundleRef, rev], "sandbox git bundle ref creation");
        createdRefs.push(bundleRef);
      }
      yield* checkedHostGit(
        runner,
        sourceRepoRoot,
        ["git", "-c", "pack.threads=1", "bundle", "create", path, ...createdRefs, ...(exclude ? [`^${exclude}`] : [])],
        "sandbox git bundle creation",
      );
    }));
    let refCleanupError: ProvisionFailure | undefined;
    for (const bundleRef of createdRefs) {
      const cleanup = yield* Effect.result(checkedHostGit(runner, sourceRepoRoot, ["git", "update-ref", "-d", bundleRef], "sandbox git bundle ref cleanup"));
      if (Result.isFailure(cleanup)) refCleanupError ??= cleanup.failure;
    }
    const failure = Result.isFailure(seeded) ? seeded.failure : refCleanupError;
    if (failure) {
      yield* removeTree(dir);
      return yield* Effect.fail(failure);
    }
    return { dir, path };
  }));

const uploadSeedBundleEffect = (params: {
  sandbox: SandboxHandle;
  runner: ProvisionCommandRunner;
  sourceRepoRoot: string;
  revs: string[];
  exclude: string | null;
}): Effect.Effect<void, ProvisionFailure> => Effect.gen(function* () {
  const key = JSON.stringify([resolve(params.sourceRepoRoot), [...params.revs].sort(), params.exclude]);
  let entry = sharedBundles.get(key);
  if (entry) {
    entry.users += 1;
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.expiry = undefined;
  } else {
    const created: SharedBundleEntry = { ready: yield* Deferred.make<PackedBundle, ProvisionFailure>(), users: 1 };
    sharedBundles.set(key, created);
    yield* Effect.forkDetach(packSeedBundle(params.runner, params.sourceRepoRoot, params.revs, params.exclude).pipe(
      // A failed pack is never reused: later provisions pack afresh.
      Effect.tapError(() => Effect.sync(() => {
        if (sharedBundles.get(key) === created) sharedBundles.delete(key);
      })),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(created.ready, exit)),
    ));
    entry = created;
  }
  const active = entry;
  yield* Deferred.await(active.ready).pipe(
    Effect.flatMap((bundle) => fromPromise(() => params.sandbox.uploadFile(bundle.path, SANDBOX_BUNDLE_PATH))),
    Effect.ensuring(releaseSharedBundle(key, active)),
  );
});

/** Pack (or join the shared pack of) the seed bundle and upload it to this sandbox; uploads stay per sandbox. Exported for tests. */
export function uploadSeedBundle(params: {
  sandbox: SandboxHandle;
  runner: ProvisionCommandRunner;
  sourceRepoRoot: string;
  revs: string[];
  exclude: string | null;
  env?: ProvisionEnv;
}): Promise<void> {
  return runProvision(uploadSeedBundleEffect(params), params.env);
}

/**
 * Which of `revs` the sandbox checkout already holds as commits (one exec).
 * A probe that fails reports none, so everything is bundled as before.
 */
const sandboxRevisionsPresent = (sandbox: SandboxHandle, workspaceRoot: string, revs: string[]): Effect.Effect<Set<string>, Rejected> => Effect.gen(function* () {
  const probe = yield* fromPromise(() => sandbox.exec(
    ["sh", "-c", 'for r; do git cat-file -e "$r^{commit}" 2>/dev/null && echo "$r"; done; exit 0', "--", ...revs],
    { cwd: workspaceRoot, timeoutMs: SETUP_TIMEOUT_MS },
  ));
  if (probe.exitCode !== 0) {
    yield* Console.warn(`[sandbox] ${sandbox.sandboxId}: revision probe failed (${probe.exitCode}: ${outputTail(probe.stderr || probe.stdout, 400)}); bundling every revision`);
    return new Set<string>();
  }
  const listed = new Set(probe.stdout.split("\n").map((line) => line.trim()));
  return new Set(revs.filter((rev) => listed.has(rev)));
});

/**
 * Put `baseRev` and every required revision into the sandbox checkout. The
 * image is a depth-1 clone at `snapshotBakedRev`, plus any extra commits the
 * snapshot baked depth-1 beside it (`refs/baked-extra/*`, e.g. trusted bases
 * older than the baked HEAD). One probe finds the wanted revisions the image
 * already holds; those are neither bundled nor fetched, and when nothing else
 * is pending the seed is "baked". For the rest, when the baked commit is an
 * ancestor of every pending revision the bundle is thin (`^snapshotBakedRev`,
 * whose only prerequisite is the baked commit); otherwise it carries full
 * history. A thin bundle the sandbox cannot verify is replaced once by a full one.
 */
const seedSandboxCheckout = (params: {
  sandbox: SandboxHandle;
  runner: ProvisionCommandRunner;
  sourceRepoRoot: string;
  baseRev: string;
  snapshotBakedRev: string;
  workspaceRoot: string;
  requiredRevs: string[];
}): Effect.Effect<SandboxSeedResult, ProvisionFailure> => Effect.gen(function* () {
  const { sandbox, runner, sourceRepoRoot, baseRev, snapshotBakedRev: bakedRev, workspaceRoot } = params;
  const requiredRevs = [...new Set(params.requiredRevs.filter((value) => value && value !== baseRev))];
  // Fail closed: a claim whose required revision (e.g. its trusted base) cannot reach the sandbox is not provisioned.
  for (const rev of requiredRevs) {
    const present = yield* hostCommitPresent(runner, sourceRepoRoot, rev);
    if (present.exitCode !== 0) {
      return yield* failed(`sandbox required revision ${rev} is not a commit in the host checkout ${sourceRepoRoot} (git rev-parse exited ${present.exitCode}${(present.stderr || present.stdout).trim() ? `: ${outputTail((present.stderr || present.stdout).trim(), 400)}` : ""}); the sandbox cannot be seeded with it`);
    }
  }
  const wanted = [baseRev, ...requiredRevs];
  const notBaked = wanted.filter((rev) => rev !== bakedRev);
  if (notBaked.length === 0) {
    yield* checkedSandboxExec(
      sandbox,
      ["git", "rev-parse", "--verify", `${baseRev}^{commit}`],
      workspaceRoot,
      "sandbox baked revision verification",
    );
    return { kind: "baked" as const, requiredRevs };
  }
  const present = yield* sandboxRevisionsPresent(sandbox, workspaceRoot, notBaked);
  const bakedExtra = notBaked.filter((rev) => present.has(rev));
  const extra = bakedExtra.length > 0 ? { bakedExtra } : {};
  const pending = notBaked.filter((rev) => !present.has(rev));
  if (pending.length === 0) {
    for (const rev of wanted) {
      yield* checkedSandboxExec(
        sandbox,
        ["git", "rev-parse", "--verify", `${rev}^{commit}`],
        workspaceRoot,
        rev === baseRev ? "sandbox baked revision verification" : "sandbox required revision verification",
      );
    }
    return { kind: "baked" as const, requiredRevs, ...extra };
  }
  // A full bundle carries every wanted revision the image does not already hold.
  const fullRevs = wanted.filter((rev) => !present.has(rev));

  let thin = Boolean(bakedRev);
  for (const rev of pending) {
    if (!thin) break;
    thin = yield* hostIsAncestor(runner, sourceRepoRoot, bakedRev, rev);
  }
  let kind: SandboxSeedKind = thin ? "thin" : "full";
  yield* uploadSeedBundleEffect({ sandbox, runner, sourceRepoRoot, revs: thin ? pending : fullRevs, exclude: thin ? bakedRev : null });
  const verifyCommand = ["git", "bundle", "verify", SANDBOX_BUNDLE_PATH];
  const verifyBundle = fromPromise(() => sandbox.exec(verifyCommand, { cwd: workspaceRoot, timeoutMs: SETUP_TIMEOUT_MS }));
  let verify = yield* verifyBundle;
  let thinFallback = false;
  if (verify.exitCode !== 0 && kind === "thin") {
    yield* Console.warn(`[sandbox] ${sandbox.sandboxId}: thin bundle failed verification (${outputTail(verify.stderr || verify.stdout, 400)}); retrying with a full bundle`);
    kind = "full";
    thinFallback = true;
    yield* uploadSeedBundleEffect({ sandbox, runner, sourceRepoRoot, revs: fullRevs, exclude: null });
    verify = yield* verifyBundle;
  }
  if (verify.exitCode !== 0) {
    return yield* failed(`sandbox git bundle verification failed (${verify.exitCode}): ${outputTail(verify.stderr || verify.stdout)}`);
  }
  yield* checkedSandboxExec(
    sandbox,
    ["git", "fetch", SANDBOX_BUNDLE_PATH, ...(kind === "thin" ? pending : fullRevs)],
    workspaceRoot,
    "sandbox git bundle fetch",
  );
  for (const rev of requiredRevs) {
    yield* checkedSandboxExec(
      sandbox,
      ["git", "rev-parse", "--verify", `${rev}^{commit}`],
      workspaceRoot,
      "sandbox required revision verification",
    );
  }
  return { kind, ...(thinFallback ? { thinFallback } : {}), requiredRevs, ...extra };
});

/** Total provisions tried when the runner cannot exec the i386 wibo binary (default 3, min 1). */
export const SANDBOX_WIBO_EXEC_ATTEMPTS_ENV = "ORCH_SANDBOX_WIBO_EXEC_ATTEMPTS";
const DEFAULT_WIBO_EXEC_ATTEMPTS = 3;
const WIBO_ENOEXEC = /wibo-real cannot exec on (\S+) (\S+): \[Errno 8\]/;

/** The wibo exec probe failed with ENOEXEC: this runner's kernel cannot exec 32-bit i386 binaries. */
export class SandboxWiboExecError extends Data.TaggedError("SandboxWiboExecError")<{ readonly message: string; readonly sandboxId: string; readonly kernel: string }> {}

type ProvisionSandboxWorkspaceParams = {
  provider: SandboxProvider;
  sourceRepoRoot: string;
  baseRev: string;
  snapshotBakedRev: string;
  workspaceRoot: string;
  snapshot: string;
  resources: SandboxResourceClass;
  ttlSeconds: number;
  labels: SandboxProvisionLabels;
  reportArtifactSources: WorkerReportArtifactSource[];
  event: { store: StateStore; context: SandboxCreatedEventContext };
  commandRunner?: ProvisionCommandRunner;
  /** Revisions the sandbox must also contain (e.g. an unverified target's trusted base). */
  requiredRevs?: string[];
  /** Files written into the checkout after checkout (e.g. the unverified-matches evidence list). */
  sandboxFiles?: SandboxWorkspaceFile[];
  /** Prebuilt tool data synced under /opt/tool-data (e.g. the asm-window index). */
  toolData?: SandboxToolDataTree[];
  /** The provisioning env knobs (`ORCH_SANDBOX_*`); absent, they come from the process environment. */
  env?: ProvisionEnv;
};

/**
 * Creates and provisions one sandbox. Some Daytona runners cannot exec the
 * i386 wibo binary (ENOEXEC); that one failure is retried on a fresh sandbox
 * (each create goes through the provider, so create admission sees it), up to
 * ORCH_SANDBOX_WIBO_EXEC_ATTEMPTS total. Every other failure throws at once.
 */
export function provisionSandboxWorkspace(params: ProvisionSandboxWorkspaceParams): Promise<ProvisionSandboxWorkspaceResult> {
  return runProvision(Effect.gen(function* () {
    const attempts = yield* envCount(SANDBOX_WIBO_EXEC_ATTEMPTS_ENV, DEFAULT_WIBO_EXEC_ATTEMPTS, 1);
    const kernels: string[] = [];
    for (let attempt = 1; ; attempt++) {
      const provisioned = yield* Effect.result(provisionSandboxWorkspaceOnce(params));
      if (Result.isSuccess(provisioned)) return provisioned.success;
      const error = provisioned.failure;
      if (error._tag !== "SandboxWiboExecError") return yield* Effect.fail(error);
      kernels.push(error.kernel);
      if (attempt >= attempts) {
        return yield* new SandboxProvisionError({
          message: `sandbox provisioning failed: ${attempts} sandbox${attempts === 1 ? "" : "es"} in a row landed on Daytona runners that cannot exec the 32-bit i386 wibo binary (ENOEXEC; kernels ${kernels.join(", ")}); every MWCC compile needs it. Last: ${error.message}`,
          cause: error,
        });
      }
      yield* Console.warn(`[sandbox] ${error.sandboxId}: runner cannot exec i386 wibo (${error.kernel}); retrying on a new sandbox (attempt ${attempt + 1}/${attempts})`);
    }
  }), params.env);
}

const provisionSandboxWorkspaceOnce = (params: ProvisionSandboxWorkspaceParams): Effect.Effect<ProvisionSandboxWorkspaceResult, ProvisionFailure | SandboxWiboExecError> => {
  const runner = params.commandRunner ?? defaultRunner;
  let sandbox: SandboxHandle | undefined;
  const provision = Effect.gen(function* () {
    const created = yield* fromPromise(() => params.provider.create({
      snapshot: params.snapshot,
      labels: { ...params.labels },
      resources: { ...params.resources },
      ttlMinutes: Math.ceil(params.ttlSeconds / 60) + 30,
    }));
    sandbox = created;
    yield* fromSync(() => emitSandboxCreatedEvent(params.event.store, {
      ...params.event.context,
      sandboxId: created.sandboxId,
      snapshot: params.snapshot,
      cpu: params.resources.cpu,
      memoryGiB: params.resources.memoryGiB,
      diskGiB: params.resources.diskGiB,
    }));
    const seed = yield* seedSandboxCheckout({
      sandbox: created,
      runner,
      sourceRepoRoot: params.sourceRepoRoot,
      baseRev: params.baseRev,
      snapshotBakedRev: params.snapshotBakedRev,
      workspaceRoot: params.workspaceRoot,
      requiredRevs: params.requiredRevs ?? [],
    });
    yield* Console.log(`[sandbox] ${created.sandboxId} seeded ${params.baseRev.slice(0, 12)} via ${seed.kind}${seed.thinFallback ? " (thin bundle failed verification)" : ""} bundle; required revisions ${seed.requiredRevs.length}`);

    // Baked workspaces may carry dirty tracked files; the claim's identity is baseRev.
    yield* checkedSandboxExec(
      created,
      ["git", "checkout", "--force", "--detach", params.baseRev],
      params.workspaceRoot,
      "sandbox detached checkout",
    );
    for (const file of params.sandboxFiles ?? []) {
      const remotePath = yield* sandboxWorkspacePath(params.workspaceRoot, file.relativePath);
      yield* checkedSandboxExec(created, ["mkdir", "-p", posix.dirname(remotePath)], params.workspaceRoot, "sandbox file directory creation");
      yield* fromPromise(() => created.writeFile(remotePath, file.content));
    }
    yield* ensureSandboxCompilerSourceLinkEffect(created, params.workspaceRoot);
    const toolpackId = yield* fromSync(() => defaultToolpackId());
    yield* ensureSandboxToolpackEffect(created, {
      hostToolpackRoot: yield* fromSync(() => toolpackRoot(toolpackId)),
      toolpackId,
    });
    yield* ensureSandboxQaAssetsEffect(created, { orchestratorRoot: yield* fromSync(() => packageRoot()), gameId: params.labels.game_id });
    for (const tree of params.toolData ?? []) {
      if (!(yield* ensureSandboxToolDataEffect(created, tree))) {
        yield* Console.warn(`[sandbox] ${created.sandboxId}: no ${tree.toolId} data at ${tree.hostRoot}; the tool reports it missing in this sandbox`);
      }
    }
    for (const source of params.reportArtifactSources) {
      yield* fromPromise(() => created.uploadFile(source.sourcePath, posix.resolve(params.workspaceRoot, source.relativePath)));
    }
    yield* checkedSandboxExec(
      created,
      [
        "/bin/sh",
        "-c",
        "test -x build/tools/wibo-real && test -x build/tools/objdiff-cli && test -x build/tools/dtk",
      ],
      params.workspaceRoot,
      "sandbox canonical tool verification",
    );
    // wibo is a 32-bit i386 binary: some Daytona runners cannot exec it (ENOEXEC), and every MWCC
    // compile in this sandbox would fail. Python, not sh: sh retries an ENOEXEC file as a script.
    const wiboProbe = yield* fromPromise(() => created.exec(
      [
        "python3",
        "-c",
        "import os,subprocess,sys\ntry: subprocess.run(['build/tools/wibo-real','--help'],capture_output=True,timeout=30)\nexcept OSError as e: sys.exit(f'wibo-real cannot exec on {os.uname().release} {os.uname().machine}: {e}')",
      ],
      { cwd: params.workspaceRoot, timeoutMs: SETUP_TIMEOUT_MS },
    ));
    if (wiboProbe.exitCode !== 0) {
      const output = wiboProbe.stderr || wiboProbe.stdout;
      const message = `sandbox wibo exec probe failed (${wiboProbe.exitCode}): ${outputTail(output)}`;
      const kernel = WIBO_ENOEXEC.exec(output)?.[1];
      return yield* (kernel === undefined ? failed(message) : new SandboxWiboExecError({ message, sandboxId: created.sandboxId, kernel }));
    }
    return { sandboxId: created.sandboxId, workspaceRoot: params.workspaceRoot, seed };
  });
  // Nothing is returned on a failure, so the sandbox this attempt created is deleted (best effort).
  const deleteCreated = Effect.suspend(() => {
    const leftover = sandbox;
    if (!leftover) return Effect.void;
    return fromPromise(() => params.provider.delete(leftover.sandboxId, "provision_failure")).pipe(
      Effect.andThen(fromSync(() => {
        const eventContext = params.event.context;
        emitSandboxDeletedEvent(params.event.store, {
          gameId: eventContext.gameId,
          sandboxId: leftover.sandboxId,
          correlationId: eventContext.correlationId,
          causationId: eventContext.causationId,
          traceId: eventContext.traceId,
          ...(eventContext.actor === undefined ? {} : { actor: eventContext.actor }),
          ...(eventContext.occurredAt === undefined ? {} : { occurredAt: eventContext.occurredAt }),
          ...(eventContext.parentSpanId === undefined ? {} : { parentSpanId: eventContext.parentSpanId }),
          reason: "provision_failure",
          jobId: eventContext.jobId,
          claimId: eventContext.claimId,
        });
      })),
      Effect.ignore,
    );
  });
  return provision.pipe(Effect.onError(() => deleteCreated));
};
