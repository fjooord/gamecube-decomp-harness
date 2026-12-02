/** Disposable build workspaces. The host owns Git/state; Daytona owns toolchains.
 * Transfer source and small evidence only, never host binaries, object caches,
 * credentials, or databases. A failed/changed-source build cannot publish results.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Console, Data, Duration, Effect } from "effect";
import { buildSandboxRuntimeOptions, listGames, resolveGameEffect, type ResolvedGame } from "@server/core/game-registry/resolver.js";
import { DaytonaSandboxProvider, type SandboxHandle, type SandboxProvider } from "@server/core/job-queue/sandbox.js";
import { ensureSandboxToolpack } from "@server/core/job-queue/provisioning.js";
import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, reason, Rejected, runPromise } from "@server/core/shared/run";
import { runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import { REMOTE_STEERING_INPUTS, type BuildTask } from "./execution.js";
import { steeringGamePolicyError, steeringGamePolicyProblem } from "../steering/game-policy.js";
import { GLOBAL_STANDARDS_SLICES_RELATIVE_PATH } from "../qa/scan-diff.js";

/** The remote build refused its input or setup, or its result cannot be published. */
export class DaytonaBuildError extends Data.TaggedError("DaytonaBuildError")<{ readonly message: string }> {}

/** The build task failed inside the sandbox; it carries the worker's failure fields (buildFixerDiagnostics, logPaths). */
export class RemoteBuildFailure extends Data.TaggedError("RemoteBuildFailure")<{ readonly message: string; readonly [key: string]: unknown }> {}

const fail = (message: string) => new DaytonaBuildError({ message });

const REMOTE_ORCHESTRATOR = "/opt/build-orchestrator";
const REMOTE_RUNNER = `${REMOTE_ORCHESTRATOR}/apps/server/src/core/knowledge/build-worker.mjs`;
const DEFAULT_TIMEOUT = 60 * 60_000;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const within = (root: string, path: string) => isAbsolute(path) && (resolve(path) === resolve(root) || resolve(path).startsWith(`${resolve(root)}${sep}`));

const git = (root: string, args: string[]) => Effect.gen(function* () {
  const result = yield* runCommandEffect(root, ["git", ...args], { timeoutMs: 300_000 });
  if (result.exitCode !== 0) return yield* fail(`Build source git ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
});

const FINDER_METADATA = /(?:^|\/)\.DS_Store$/;

type BuildSourceIdentity = { head: string; patch: string; files: Array<{ path: string; bytes: Buffer; executable: boolean }>; digest: string; tree: string };

/**
 * Host integrations keep writing and committing into the shared checkout, so a
 * single capture can straddle one: its patch and its tree then describe
 * different checkouts and the sandbox tree never matches. Accept a capture only
 * once two consecutive reads agree.
 */
export const buildSourceIdentityEffect = (repoRoot: string, attempts = 10) => Effect.gen(function* () {
  let previous = yield* captureSourceIdentity(repoRoot);
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    const current = yield* captureSourceIdentity(repoRoot);
    if (current.digest === previous.digest) return current;
    previous = current;
    // Integrations land in bursts while many workers run; back off (0.25s doubling to 2s,
    // about 13s in all) so a burst can finish instead of exhausting the captures.
    yield* Effect.sleep(Duration.millis(Math.min(2_000, 250 * 2 ** (attempt - 1))));
  }
  return yield* fail(`Build source kept changing across ${attempts} captures; refusing an inconsistent snapshot`);
});

export function buildSourceIdentity(repoRoot: string, attempts = 10): Promise<BuildSourceIdentity> {
  return runPromise(buildSourceIdentityEffect(repoRoot, attempts));
}

const captureSourceIdentity = (repoRoot: string) => Effect.gen(function* () {
  const head = (yield* git(repoRoot, ["rev-parse", "HEAD"])).trim();
  // Pin every later read to this commit: an integration can move HEAD while the
  // identity is captured, and a tree from one commit with a patch against another
  // never matches the sandbox checkout.
  const patch = yield* git(repoRoot, ["diff", "--binary", "--no-ext-diff", head]);
  const submodules = yield* git(repoRoot, ["submodule", "status", "--recursive"]);
  if (submodules.trim()) return yield* fail("Remote build source capture requires explicit submodule bundles; refusing an incomplete source snapshot");
  // macOS rewrites Finder metadata at will; it is never build input and would churn the identity.
  const names = (yield* git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean)
    .filter((path) => !FINDER_METADATA.test(path)).sort();
  const files: Array<{ path: string; bytes: Buffer; executable: boolean }> = [];
  for (const path of names) {
    if (!within(repoRoot, resolve(repoRoot, path))) return yield* fail(`Invalid build input: ${path}`);
    const info = yield* fromPromise(() => lstat(resolve(repoRoot, path)));
    if (!info.isFile()) return yield* fail(`Build input must be a regular file: ${path}`);
    const bytes = yield* fromPromise(() => readFile(resolve(repoRoot, path)));
    files.push({ path, bytes, executable: !!(info.mode & 0o111) });
  }
  const tree = yield* Effect.acquireUseRelease(
    fromPromise(() => mkdtemp(resolve(tmpdir(), "build-index-"))),
    (indexDir) => Effect.gen(function* () {
      let written = "";
      for (const args of [["read-tree", head], ["add", "-A", "--", ".", ":(exclude,glob)**/.DS_Store"], ["write-tree"]]) {
        const result = yield* runCommandEffect(repoRoot, ["git", ...args], { env: { GIT_INDEX_FILE: resolve(indexDir, "index") } });
        if (result.exitCode !== 0) return yield* fail(`Build input tree capture failed: ${result.stderr}`);
        if (args[0] === "write-tree") written = result.stdout.trim();
      }
      return written;
    }),
    (indexDir) => Effect.ignore(fromPromise(() => rm(indexDir, { recursive: true, force: true }))),
  );
  const identity: BuildSourceIdentity = { head, patch, files, tree, digest: digest(JSON.stringify([head, tree, patch, files.map(file => [file.path, file.executable, digest(file.bytes)])])) };
  return identity;
});

const gameForCheckout = (repoRoot: string) => Effect.gen(function* () {
  const common = (yield* git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  for (const entry of yield* fromSync(() => listGames())) {
    const game = yield* resolveGameEffect({ gameId: entry.id });
    if (!existsSync(game.repoRoot)) continue;
    const gameCommon = (yield* git(game.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    if (common === gameCommon) return game;
  }
  return yield* fail(`No registered game's checkout owns ${repoRoot}; remote build refused. ORCH_BUILD_EXECUTION=local is an explicit development override.`);
});

export function mapBuildPaths<T>(value: T, mappings: Array<[string, string]>): T {
  if (typeof value === "string") return mappings.reduce<string>((text, [from, to]) => text.replaceAll(from, to), value) as T;
  if (Array.isArray(value)) return value.map(item => mapBuildPaths(item, mappings)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapBuildPaths(item, mappings)])) as T;
  return value;
}

const buildWorkerEffect = (path: string) => Effect.gen(function* () {
  const result = yield* fromPromise(() => Bun.build({ entrypoints: [resolve(import.meta.dir, "task-worker.ts")], target: "bun", format: "esm", minify: false }));
  if (!result.success) return yield* fail(`Build worker bundle failed: ${result.logs.join("\n")}`);
  const output = result.outputs[0];
  invariant(output, "A successful worker bundle has one output");
  yield* fromPromise(async () => writeFile(path, new Uint8Array(await output.arrayBuffer())));
});

function buildWorker(path: string): Promise<void> {
  return runPromise(buildWorkerEffect(path));
}

const uploadTree = (sandbox: SandboxHandle, local: string, remote: string, allowedRoot: string): Effect.Effect<void, DaytonaBuildError | Rejected> => Effect.gen(function* () {
  if (!existsSync(local)) return;
  yield* fromPromise(() => sandbox.exec(["mkdir", "-p", remote], { timeoutMs: 30_000 }));
  for (const entry of yield* fromPromise(() => readdir(local, { withFileTypes: true }))) {
    if (entry.name.endsWith(".env") || entry.name === "local.env" || entry.name === "__pycache__") continue;
    if (entry.isDirectory()) yield* uploadTree(sandbox, resolve(local, entry.name), `${remote}/${entry.name}`, allowedRoot);
    else if (entry.isFile()) yield* fromPromise(() => sandbox.uploadFile(resolve(local, entry.name), `${remote}/${entry.name}`));
    else if (entry.isSymbolicLink()) {
      const target = yield* fromPromise(() => realpath(resolve(local, entry.name)));
      if (!within(allowedRoot, target) || !(yield* fromPromise(() => lstat(target))).isFile()) return yield* fail(`Unsupported QA asset symlink: ${entry.name}`);
      yield* fromPromise(() => sandbox.uploadFile(target, `${remote}/${entry.name}`));
    }
  }
});

const STEERING_LESSONS_DIR = "knowledge/sources/injectable/steering_lessons";
const STEERING_LESSON_FILES = ["evidence_approvals.jsonl", "lessons.jsonl", "review_rulings.jsonl"];

/**
 * A `steering` task reads what the host split reads from the host: the game's
 * `game.json` (link-map and stack-frame policy), its evidence approvals,
 * lessons and the review rulings next to them. They go to
 * `REMOTE_STEERING_INPUTS/games/<id>/` in the game-dir layout, so
 * `ORCH_GAME_DIR` resolves them exactly as on the host. `uploads` adds
 * per-call files (e.g. `apply --report`): `{remote path: host path}`, the
 * remote under `REMOTE_STEERING_INPUTS` and outside the game dir. Returns the
 * game env the worker gate passes too.
 */
const uploadSteeringInputs = (sandbox: SandboxHandle, game: ResolvedGame, uploads: unknown) => Effect.gen(function* () {
  const gameDir = `${REMOTE_STEERING_INPUTS}/games/${game.gameId}`;
  // Validated before provisioning (steeringGamePolicyProblem): always present.
  const files: Array<[string, string]> = [[game.descriptorPath, `${gameDir}/game.json`]];
  for (const name of STEERING_LESSON_FILES) {
    const local = resolve(game.gameDir, STEERING_LESSONS_DIR, name);
    if (existsSync(local)) files.push([local, `${gameDir}/${STEERING_LESSONS_DIR}/${name}`]);
  }
  if (uploads !== undefined) {
    if (!uploads || typeof uploads !== "object" || Array.isArray(uploads)) return yield* fail("Invalid steering uploads");
    for (const [remote, local] of Object.entries(uploads as Record<string, unknown>)) {
      if (typeof local !== "string" || !isAbsolute(local) || !existsSync(local) || !(yield* fromPromise(() => lstat(local))).isFile()) return yield* fail(`Invalid steering input: ${String(local)}`);
      if (!within(REMOTE_STEERING_INPUTS, remote) || within(gameDir, remote)) return yield* fail(`Invalid steering input destination: ${remote}`);
      files.push([local, remote]);
    }
  }
  for (const [local, remote] of files) {
    const made = yield* fromPromise(() => sandbox.exec(["mkdir", "-p", dirname(remote)], { timeoutMs: 30_000 }));
    if (made.exitCode !== 0) return yield* fail(`Daytona build setup failed (${made.exitCode}): ${made.stderr || made.stdout}`);
    yield* fromPromise(() => sandbox.uploadFile(local, remote));
  }
  const env: Record<string, string> = { ORCH_GAME_ID: game.gameId, ORCH_GAME_DIR: gameDir };
  return env;
});

// The worker's result file. It is read back from the sandbox and only checked field by field below.
interface BuildResponse { value?: unknown; failure?: { message: string; [key: string]: unknown }; artifacts: string[]; sourcePatch?: string }
export interface BuildDependencies {
  provider?: SandboxProvider; game?: ResolvedGame; bundleWorker?: (path: string) => Promise<void>;
  /**
   * Abort: the build stops waiting at once and rejects; the `finally` deletes the sandbox, so the
   * command running there dies with it. Absent (every caller but the explain consumer): unchanged.
   */
  signal?: AbortSignal;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(`Daytona build aborted${signal.reason ? `: ${String(signal.reason)}` : ""}`);
}

/** `work`, unless `signal` aborts first; an abandoned `work` settling later is ignored. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) { work.catch(() => undefined); return Promise.reject(abortError(signal)); }
  return new Promise<T>((resolveWork, rejectWork) => {
    const onAbort = () => { work.catch(() => undefined); rejectWork(abortError(signal)); };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolveWork, rejectWork).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export const executeDaytonaBuildEffect = <T>(checkout: string, buildTask: BuildTask, dependencies: BuildDependencies = {}) => Effect.gen(function* () {
  let task = buildTask;
  const repoRoot = resolve(checkout);
  const game = dependencies.game ?? (yield* gameForCheckout(repoRoot));
  const profile = buildSandboxRuntimeOptions(game);
  // A steering task's link-map and stack-frame rules come from game.json: without a valid one nothing is provisioned.
  if (task.kind === "steering") {
    const problem = yield* fromSync(() => steeringGamePolicyProblem(game.descriptorPath, game.gameId));
    if (problem) return yield* fail(steeringGamePolicyError(problem));
  }
  if (!profile.snapshot_name) return yield* fail(`No Daytona snapshot configured for ${game.gameId}; refusing local build fallback`);
  const snapshotName = profile.snapshot_name;
  const source = yield* buildSourceIdentityEffect(repoRoot);
  const id = `build-${randomUUID()}`;
  const evidenceDir = resolve(game.stateDir, "builds", id);
  yield* fromPromise(() => mkdir(evidenceDir, { recursive: true }));
  const temp = yield* fromPromise(() => mkdtemp(resolve(tmpdir(), "daytona-build-")));
  const provider = dependencies.provider ?? new DaytonaSandboxProvider();
  let sandbox: SandboxHandle | undefined;
  const record: Record<string, unknown> = { id, gameId: game.gameId, task: task.kind, pid: process.pid, sourceHead: source.head, sourceDigest: source.digest, snapshot: snapshotName, createdAt: new Date().toISOString(), status: "provisioning" };
  const persist = fromPromise(() => writeFile(resolve(evidenceDir, "execution.json"), JSON.stringify(record, null, 2) + "\n"));
  yield* persist;
  const remoteRoot = profile.workspace_root;
  const remoteLog = "/tmp/build-task-logs";
  const toRemote: Array<[string, string]> = [[repoRoot, remoteRoot], [game.orchestratorRoot, REMOTE_ORCHESTRATOR]];
  const toHost: Array<[string, string]> = [[remoteLog, resolve(evidenceDir, "logs")], [remoteRoot, repoRoot], [REMOTE_ORCHESTRATOR, game.orchestratorRoot]];
  const signal = dependencies.signal;
  const heartbeat = setInterval(() => console.error(`[build] ${id}: ${record.status} in Daytona ${sandbox?.sandboxId ?? "provisioning"}`), 30_000);
  heartbeat.unref();

  const build = Effect.gen(function* () {
    const box = yield* fromPromise(() => provider.create({ snapshot: snapshotName, resources: {
      cpu: profile.resource_class.cpu, memoryGiB: profile.resource_class.memory_gib, diskGiB: profile.resource_class.disk_gib,
    }, labels: { game_id: game.gameId, purpose: "harness-build", build_id: id }, ttlMinutes: 90, ephemeral: true }));
    sandbox = box;
    const exec = (command: string[], timeoutMs = 600_000) => Effect.gen(function* () {
      const result = yield* fromPromise(() => abortable(box.exec(command, { cwd: remoteRoot, timeoutMs }), signal));
      if (result.exitCode !== 0) return yield* fail(`Daytona build setup failed (${result.exitCode}): ${result.stderr || result.stdout}`);
      return result;
    });
    record.sandboxId = box.sandboxId;
    yield* persist;
    if (signal?.aborted) return yield* new Rejected({ cause: abortError(signal) });
    const bundlePath = resolve(temp, "source.bundle");
    // The image clone is shallow at the baked revision, so a symbol-check
    // baseline below that boundary must travel in the bundle as its own head
    // (git bundle only records refs, never raw ids).
    const baselineRevision = task.kind === "symbol-check" && typeof task.input.baselineRevision === "string" ? task.input.baselineRevision : null;
    const baselineRef = baselineRevision ? `refs/decomp-orchestrator/symbol-baseline/${id}` : null;
    // Bundle a ref pinned to the captured head, not HEAD: integrations keep
    // committing to the shared checkout, and a HEAD that moves mid-bundle can
    // leave the bundle empty or missing the captured commit as a tip.
    const sourceRef = `refs/decomp-orchestrator/build-source/${id}`;
    yield* git(repoRoot, ["update-ref", sourceRef, source.head]);
    if (baselineRef && baselineRevision) yield* git(repoRoot, ["update-ref", baselineRef, baselineRevision]);
    yield* git(repoRoot, ["-c", "pack.threads=1", "bundle", "create", bundlePath, sourceRef, ...(baselineRef ? [baselineRef] : [])]).pipe(
      Effect.ensuring(Effect.gen(function* () {
        yield* Effect.ignore(git(repoRoot, ["update-ref", "-d", sourceRef]));
        if (baselineRef) yield* Effect.ignore(git(repoRoot, ["update-ref", "-d", baselineRef]));
      })),
    );
    yield* fromPromise(() => box.uploadFile(bundlePath, "/tmp/build-source.bundle"));
    yield* exec(["git", "fetch", "/tmp/build-source.bundle", source.head]);
    if (baselineRef) yield* exec(["git", "fetch", "/tmp/build-source.bundle", `${baselineRef}:${baselineRef}`]);
    yield* exec(["git", "checkout", "--force", "--detach", source.head]);
    // Snapshots can bake untracked junk (e.g. a macOS .DS_Store) that `git add -A`
    // would fold into the remote tree. Drop untracked, non-ignored files only;
    // ignored toolchains, orig assets, and build caches stay. Host inputs follow.
    yield* exec(["git", "clean", "-fd"]);
    // Discard only artifacts in this disposable sandbox, retaining its Linux
    // compiler/tool/original assets. Never upload host build caches.
    yield* exec(["python3", "-c", "from pathlib import Path\nfor p in Path('build').rglob('*.json'):\n if p.name in ('report.json','report_changes.json','baseline.json'): p.unlink()"]);
    if (source.patch) {
      yield* fromPromise(() => box.writeFile("/tmp/build-input.patch", source.patch));
      yield* exec(["git", "apply", "--binary", "/tmp/build-input.patch"]);
    }
    for (const file of source.files) {
      const path = `${remoteRoot}/${file.path}`;
      yield* exec(["mkdir", "-p", dirname(path)]);
      const local = resolve(temp, digest(file.path)); yield* fromPromise(() => writeFile(local, file.bytes));
      yield* fromPromise(() => box.uploadFile(local, path));
      yield* exec(["chmod", file.executable ? "755" : "644", path]);
    }
    yield* exec(["git", "add", "-A"]);
    const remoteTree = (yield* exec(["git", "write-tree"])).stdout.trim();
    if (remoteTree !== source.tree) return yield* fail(`Sandbox source tree mismatch: expected ${source.tree}, received ${remoteTree}`);
    const reportPath = game.validation.reportPath ?? "build/GALE01/report.json";
    for (const name of ["baseline.json", "report.json", "report_changes.json"]) {
      const local = resolve(repoRoot, dirname(reportPath), name);
      if (existsSync(local)) {
        const remote = `${remoteRoot}/${relative(repoRoot, local)}`;
        yield* exec(["mkdir", "-p", dirname(remote)]);
        yield* fromPromise(() => box.uploadFile(local, remote));
      }
    }
    if (task.kind === "qa") {
      yield* fromPromise(() => ensureSandboxToolpack(box, { hostToolpackRoot: resolve(game.orchestratorRoot, "toolpacks/gamecube-decomp"), toolpackId: "gamecube-decomp" }));
      yield* exec(["mkdir", "-p", `${REMOTE_ORCHESTRATOR}/toolpacks`]);
      yield* exec(["cp", "-a", "/opt/toolpacks/gamecube-decomp", `${REMOTE_ORCHESTRATOR}/toolpacks/gamecube-decomp`]);
      yield* fromPromise(() => box.writeFile(`${REMOTE_ORCHESTRATOR}/package.json`, JSON.stringify({ name: "harness-build-runner", private: true })));
      // Global standards live in the platform-level knowledge root; the scan
      // composes them with the game's own tree (Melee's is an empty shell).
      // Banned-pattern data is still Melee review-corpus data, so its game dir
      // is uploaded alongside the scanned game's.
      yield* uploadTree(box, resolve(game.orchestratorRoot, GLOBAL_STANDARDS_SLICES_RELATIVE_PATH), `${REMOTE_ORCHESTRATOR}/${GLOBAL_STANDARDS_SLICES_RELATIVE_PATH}`, game.orchestratorRoot);
      for (const gameId of new Set([game.gameId, "melee"])) {
        const dir = resolve(game.orchestratorRoot, "games", gameId);
        yield* exec(["mkdir", "-p", `${REMOTE_ORCHESTRATOR}/games/${gameId}`]);
        yield* fromPromise(() => box.uploadFile(resolve(dir, "game.json"), `${REMOTE_ORCHESTRATOR}/games/${gameId}/game.json`));
        const parts = gameId === game.gameId
          ? ["config", "knowledge/sources/injectable/decomp_standards/standards", "knowledge/sources/injectable/banned_patterns/data"]
          : ["knowledge/sources/injectable/banned_patterns/data"];
        for (const part of parts) yield* uploadTree(box, resolve(dir, part), `${REMOTE_ORCHESTRATOR}/games/${gameId}/${part}`, game.orchestratorRoot);
      }
      const diffFile = task.input.diffFile;
      if (typeof diffFile === "string") {
        const remote = "/tmp/qa-input.diff";
        yield* fromPromise(() => box.uploadFile(diffFile, remote));
        task = { ...task, input: { ...task.input, diffFile: remote } };
      }
    }
    // Steering tasks run the host's toolpack (stamp-checked, so a current image costs one read) against the host's policy inputs.
    // `apply` (applyEdits) may edit source; the edit reaches the host only through the verified patch below.
    const steeringApply = task.kind === "steering" && task.input.applyEdits === true;
    let steeringEnv: Record<string, string> = {};
    if (task.kind === "steering") {
      yield* fromPromise(() => ensureSandboxToolpack(box, { hostToolpackRoot: resolve(game.orchestratorRoot, "toolpacks/gamecube-decomp"), toolpackId: "gamecube-decomp" }));
      steeringEnv = yield* uploadSteeringInputs(box, game, task.input.uploads);
    }
    // Worker images predate the host task runner. Bootstrap its pinned Linux
    // runtime remotely; no native host binary or toolchain is transferred.
    const bunPath = `${REMOTE_ORCHESTRATOR}/bin/bun`;
    yield* exec(["python3", "-c", [
      "import io, os, urllib.request, zipfile",
      "root = '/opt/build-orchestrator/bin'",
      "os.makedirs(root, exist_ok=True)",
      "data = urllib.request.urlopen('https://github.com/oven-sh/bun/releases/download/bun-v1.3.10/bun-linux-x64-baseline.zip').read()",
      "archive = zipfile.ZipFile(io.BytesIO(data))",
      "open(root + '/bun', 'wb').write(archive.read('bun-linux-x64-baseline/bun'))",
      "os.chmod(root + '/bun', 0o755)",
    ].join("\n")]);
    const bundle = resolve(temp, "worker.mjs");
    const bundleWorker = dependencies.bundleWorker;
    yield* bundleWorker ? fromPromise(() => bundleWorker(bundle)) : buildWorkerEffect(bundle);
    yield* exec(["mkdir", "-p", dirname(REMOTE_RUNNER)]);
    yield* fromPromise(() => box.uploadFile(bundle, REMOTE_RUNNER));
    const input = mapBuildPaths(task.input, toRemote);
    if (task.kind === "steering") {
      delete input.uploads;
      const options = (input.options && typeof input.options === "object" ? input.options : {}) as { env?: Record<string, string> };
      input.options = { ...options, env: { ...options.env, ...steeringEnv } };
    }
    const extraOutputs = new Map<string, string>();
    const keys = task.kind === "report-changes" ? ["baselinePath", "reportPath", "changesPath"] : task.kind === "report" ? ["baselinePath", "reportPath", "reportChangesPath"] : [];
    for (const key of keys) {
      const value = task.input[key];
      if (typeof value !== "string") continue;
      const local = resolve(repoRoot, value);
      const remote = within(repoRoot, local) ? `${remoteRoot}/${relative(repoRoot, local)}` : `/tmp/build-files/${key}.json`;
      input[key] = remote;
      extraOutputs.set(remote, local);
      yield* exec(["mkdir", "-p", dirname(remote)]);
      toHost.unshift([remote, local]);
      if (existsSync(local) && key !== "changesPath" && key !== "reportChangesPath") {
        yield* exec(["mkdir", "-p", dirname(remote)]);
        yield* fromPromise(() => box.uploadFile(local, remote));
      }
    }
    if (task.kind === "report") delete input.toolPlatform;
    if (["precommit", "autofix"].includes(task.kind)) input.cacheDir = "/tmp/build-precommit-cache";
    const timeoutMs = typeof task.input.timeoutMs === "number" ? task.input.timeoutMs : DEFAULT_TIMEOUT;
    const kind = task.kind;
    const request = { repoRoot: remoteRoot, sourceTree: source.tree, gameKind: game.kind, reportOptions: { reportPath: game.validation.reportPath, reportChangesPath: game.validation.reportChangesPath }, task: { ...task, input }, logDir: remoteLog, resultPath: "/tmp/build-result.json", artifactRoots: [`${remoteRoot}/build`, `${remoteRoot}/build-ci`], extraArtifacts: [...extraOutputs.keys()].filter(path => kind !== "report-changes" || path === input.changesPath) };
    yield* fromPromise(() => box.writeFile("/tmp/build-request.json", JSON.stringify(request)));
    record.status = "running"; yield* persist;
    yield* Console.error(`[build] ${task.kind} ${source.head.slice(0, 10)} -> Daytona ${box.sandboxId}`);
    const result = yield* fromPromise(() => abortable(box.exec(["timeout", "--signal=TERM", "--kill-after=30", String(Math.ceil(timeoutMs / 1000)), bunPath, REMOTE_RUNNER, "/tmp/build-request.json"], {
      cwd: remoteRoot, timeoutMs: timeoutMs + 60_000, env: { ORCH_BUILD_EXECUTION: "local", ORCH_GLOBAL_COMPILE_SLOTS: String(profile.resource_class.cpu) },
    }), signal));
    yield* fromPromise(() => writeFile(resolve(evidenceDir, "worker.stdout.log"), result.stdout));
    yield* fromPromise(() => writeFile(resolve(evidenceDir, "worker.stderr.log"), result.stderr));
    if (result.exitCode !== 0) return yield* fail(`Daytona build runner failed (${result.exitCode}): ${result.stderr || result.stdout}`);
    const responseText = yield* fromPromise(() => box.readFile("/tmp/build-result.json"));
    const response: BuildResponse = yield* fromSync(() => JSON.parse(responseText));
    yield* fromPromise(() => writeFile(resolve(evidenceDir, "result.json"), JSON.stringify(response, null, 2)));
    const checkoutMoved = (yield* captureSourceIdentity(repoRoot)).digest !== source.digest;
    // A QA scan reads lint policy from the checkout and scans a diff file; its
    // verdict holds for the snapshot it ran on even when integrations move the
    // shared checkout meanwhile. It still never publishes into a moved checkout.
    const stale = checkoutMoved && task.kind !== "qa";
    // format-apply returns its diff in the value for the caller to apply on the host; the sandbox edit itself is expected.
    const unexpectedEdit = !!response.sourcePatch?.trim() && !["autofix", "precommit", "format-apply"].includes(task.kind) && !steeringApply;
    const value = response.value as { exitCode?: number; status?: string; ok?: boolean } | undefined;
    const failed = !!response.failure || stale || unexpectedEdit || (value?.exitCode !== undefined && value.exitCode !== 0) || value?.ok === false || ["error", "failed", "blocked"].includes(value?.status ?? "");
    const stagedArtifacts: Array<[string, string]> = [];
    const publish = Effect.gen(function* () {
      for (const remote of response.artifacts) {
        if (resolve(remote) !== remote) return yield* fail(`Invalid build artifact: ${remote}`);
        const log = within(remoteLog, remote);
        if ((failed || checkoutMoved) && !log) continue;
        const relativePath = relative(remoteRoot, remote);
        const allowed = /^(?:build|build-ci)\/[^\n]*\/(?:report(?:_changes)?|baseline)\.json$/.test(relativePath)
          || ["build.ninja", "objdiff.json", "compile_commands.json"].includes(relativePath);
        if (!log && !allowed && !extraOutputs.has(remote)) return yield* fail(`Unexpected build artifact: ${remote}`);
        const local = extraOutputs.get(remote) ?? mapBuildPaths(remote, toHost);
        if (!extraOutputs.has(remote) && !within(repoRoot, local) && !within(evidenceDir, local)) return yield* fail(`Invalid build artifact destination: ${local}`);
        yield* fromPromise(() => mkdir(dirname(local), { recursive: true }));
        // Never follow a source-controlled symlink out of the checkout.
        if (within(repoRoot, local) && !within(yield* fromPromise(() => realpath(repoRoot)), yield* fromPromise(() => realpath(dirname(local))))) return yield* fail(`Artifact parent escapes checkout: ${local}`);
        const staged = resolve(temp, digest(remote));
        yield* fromPromise(() => box.downloadFile(remote, staged));
        if (remote.endsWith(".json")) yield* fromPromise(async () => writeFile(staged, mapBuildPaths(await readFile(staged, "utf8"), toHost)));
        stagedArtifacts.push([staged, local]);
      }
      const movedDuringTransfer = !failed && !checkoutMoved && (yield* captureSourceIdentity(repoRoot)).digest !== source.digest;
      // Same rule as the post-build check: a QA verdict stands, its artifacts are not published.
      if (movedDuringTransfer && task.kind !== "qa") return yield* fail("Checkout changed during artifact transfer; rejecting stale artifacts");
      for (const [staged, local] of movedDuringTransfer ? [] : stagedArtifacts) {
        const adjacent = `${local}.${id}.tmp`;
        yield* fromPromise(async () => { await copyFile(staged, adjacent); await rename(adjacent, local); }).pipe(
          Effect.ensuring(Effect.ignore(fromPromise(() => rm(adjacent, { force: true })))),
        );
      }
    });
    yield* publish.pipe(Effect.ensuring(Effect.ignore(fromPromise(async () => { for (const [staged] of stagedArtifacts) await rm(staged, { force: true }); }))));
    if (stale) return yield* fail("Checkout changed during Daytona build; rejecting stale artifacts");
    if (unexpectedEdit) return yield* fail("Build task changed source unexpectedly; refusing to publish tool edits");
    if (response.failure) return yield* new RemoteBuildFailure(mapBuildPaths(response.failure, toHost));
    // steering_check.py apply: a successful run on an unmoved checkout publishes its edit as a verified patch, never otherwise.
    const sourcePatch = response.sourcePatch;
    if (steeringApply && !failed && sourcePatch?.trim()) {
      const patch = resolve(temp, "steering-apply.patch"); yield* fromPromise(() => writeFile(patch, sourcePatch));
      yield* git(repoRoot, ["apply", "--check", patch]);
      yield* git(repoRoot, ["apply", patch]);
    }
    if (task.kind === "autofix" && sourcePatch?.trim()) {
      const patch = resolve(temp, "autofix.patch"); yield* fromPromise(() => writeFile(patch, sourcePatch));
      yield* git(repoRoot, ["apply", "--check", patch]);
      yield* git(repoRoot, ["apply", patch]);
    }
    record.status = failed ? "rejected" : "completed"; yield* persist;
    return mapBuildPaths(response.value, toHost) as T;
  });

  const cleanup = Effect.gen(function* () {
    clearInterval(heartbeat);
    const active = sandbox;
    if (active) {
      yield* fromPromise(() => provider.delete(active.sandboxId, "settlement")).pipe(
        Effect.tap(() => Effect.sync(() => { record.cleanedUp = true; })),
        Effect.catch((error) => Effect.gen(function* () {
          record.cleanupError = String(error.cause);
          yield* Console.error(`[build] cleanup required for ${active.sandboxId}: ${String(error.cause)}`);
        })),
      );
    }
    record.finishedAt = new Date().toISOString();
    yield* Effect.ignore(persist);
    yield* Effect.ignore(fromPromise(() => rm(temp, { recursive: true, force: true })));
  });

  return yield* build.pipe(
    Effect.onError((cause) => Effect.gen(function* () {
      const error = reason(cause);
      record.status = "failed"; record.error = error instanceof Error ? error.message : String(error);
      yield* Effect.ignore(persist);
    })),
    Effect.ensuring(cleanup),
  );
});

export function executeDaytonaBuild<T>(checkout: string, task: BuildTask, dependencies: BuildDependencies = {}): Promise<T> {
  return runPromise(executeDaytonaBuildEffect<T>(checkout, task, dependencies));
}
