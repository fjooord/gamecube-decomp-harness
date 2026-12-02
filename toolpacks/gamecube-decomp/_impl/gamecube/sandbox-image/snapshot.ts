/**
 * Rebake Daytona sandbox snapshots for a game: bundle -> extract -> pin the
 * Dockerfile ARG defaults -> `daytona snapshot create` per profile -> record
 * the snapshot in games/<id>/config/sandbox.json -> refresh the game's stale
 * build context at games/<id>/runtime/images/context/daytona-<id>-image/.
 *
 * The image bakes games/<id>/config/ into /opt/build-orchestrator, whose
 * .qa-ready stamp provisioning compares with the host tree. The script bakes the
 * sandbox.json it is about to write and restamps, so a fully successful run
 * leaves host and image stamps equal (a partial run only costs a QA resync).
 *
 * Dry run by default: prints the exact commands and the sandbox.json diff and
 * runs only read-only commands (`git rev-parse`). `--apply` executes.
 *
 *   bun snapshot.ts --game sms [--profile 1-core,4-core] [--checkout PATH]
 *     [--traced-compilers DIR] [--allow-disabled-traced] [--extra-revs-file FILE]
 *     [--work-dir DIR] [--date YYYYMMDD] [--harness-root PATH] [--apply]
 *
 * --traced-compilers and --allow-disabled-traced pass through to
 * build_image_bundle.sh (prebuilt traced MWCC plus validation evidence; default
 * games/<id>/runtime/tool-data/mwcc_native). --extra-revs-file passes through
 * too: commits baked depth-1 beside HEAD (extra-baked-revs.ts writes the list).
 *
 * Every external command goes through a CommandRunner so tests never run
 * bash, tar, git or daytona.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { invariant } from "../../../../../apps/server/src/core/shared/invariant.js";
import { fromPromise, fromSync, type Rejected, runPromise, runSync } from "../../../../../apps/server/src/core/shared/run.js";
import { bundlePlanEffect } from "./bundle-plan";
import { Console, Data, Effect, Schema } from "effect"

/** A snapshot step was refused or failed: a bad argument, a config the run cannot use, or a failed command. */
export class SnapshotError extends Data.TaggedError("SnapshotError")<{ readonly message: string }> {}

const snapshotError = (message: string) => new SnapshotError({ message });

export const CommandResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.Number),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CommandResult = typeof CommandResult.Type
/** `stream` hands the terminal to long commands (bundle, daytona); their output is not captured. */
export type CommandRunner = (argv: string[], options?: { cwd?: string; stream?: boolean }) => Promise<CommandResult>;

export interface SnapshotOptions {
  harnessRoot: string;
  games: string[];
  /** Profiles to bake; default every profile in the game's sandbox.json. */
  profiles?: string[];
  checkout?: string;
  /** Prebuilt traced MWCC with its evidence; default the game's tool-data mwcc_native. */
  tracedCompilers?: string;
  /** Warn instead of failing when the evidence gate disables a version the game requires. */
  allowDisabledTraced?: boolean;
  /** Revisions to bake beside HEAD (build_image_bundle.sh --extra-revs-file). */
  extraRevsFile?: string;
  apply: boolean;
  workDir: string;
  /** YYYYMMDD stamped into snapshot names; default today (local time). */
  date?: string;
  runner: CommandRunner;
  log?: (line: string) => void;
}

export const SnapshotUpdate = Schema.Struct({
  profile: Schema.mutableKey(Schema.String),
  snapshotName: Schema.mutableKey(Schema.String),
  bakedRev: Schema.mutableKey(Schema.String)
})
export type SnapshotUpdate = typeof SnapshotUpdate.Type

/** Dockerfile build arguments the snapshot pins as defaults (Daytona builds take no --build-arg). */
const PINNED_ARGS = ["GAME_ID", "WORKSPACE_ROOT", "REPORT_PATH", "SNAPSHOT_BAKED_REV"] as const;

/** Set `ARG NAME=value` defaults; every named ARG must appear exactly once. */
export const pinDockerfileArgsEffect = (text: string, values: Record<string, string>): Effect.Effect<string, SnapshotError> => Effect.gen(function* () {
  let out = text;
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z0-9_./:+~-]+$/.test(value)) return yield* snapshotError(`Refusing to pin ARG ${name} to ${JSON.stringify(value)}`);
    const pattern = new RegExp(`^ARG ${name}(=.*)?$`, "gm");
    const matches = out.match(pattern) ?? [];
    if (matches.length !== 1) return yield* snapshotError(`Dockerfile must declare ARG ${name} exactly once (found ${matches.length})`);
    out = out.replace(pattern, `ARG ${name}=${value}`);
  }
  return out;
});

export function pinDockerfileArgs(text: string, values: Record<string, string>): string {
  return runSync(pinDockerfileArgsEffect(text, values));
}

/** Insert or replace `key`, keeping key order (a new key goes right after `after`). */
function withKey(object: Record<string, unknown>, key: string, value: unknown, after: string): Record<string, unknown> {
  if (key in object || !(after in object)) return { ...object, [key]: value };
  return Object.fromEntries(Object.entries(object).flatMap(([k, v]) => (k === after ? [[k, v], [key, value]] : [[k, v]])));
}

/**
 * Record new snapshots in sandbox.json text (2-space JSON, key order kept).
 * A profile that inherits a top-level snapshot_baked_rev keeps inheriting when
 * every inheriting profile is rebaked in this run; otherwise it gets its own.
 */
export const updateSandboxConfigEffect = (text: string, updates: SnapshotUpdate[]) => Effect.gen(function* () {
  const config = (yield* fromSync(() => JSON.parse(text))) as Record<string, unknown>;
  const profiles = { ...(config.profiles as Record<string, Record<string, unknown>> | undefined) };
  const revs = new Set(updates.map((u) => u.bakedRev));
  const inheriting = Object.entries(profiles).filter(([, profile]) => !("snapshot_baked_rev" in profile)).map(([name]) => name);
  const rebaked = new Set(updates.map((u) => u.profile));
  const shareTopLevel = "snapshot_baked_rev" in config && revs.size === 1 && inheriting.every((name) => rebaked.has(name));
  let next: Record<string, unknown> = config;
  for (const update of updates) {
    const current = profiles[update.profile];
    if (!current) return yield* snapshotError(`sandbox.json has no profile ${update.profile}`);
    let profile = withKey(current, "snapshot_name", update.snapshotName, "");
    if ("snapshot_baked_rev" in current || !shareTopLevel) {
      profile = withKey(profile, "snapshot_baked_rev", update.bakedRev, "snapshot_name");
    }
    profiles[update.profile] = profile;
  }
  if (shareTopLevel && inheriting.length > 0) next = { ...next, snapshot_baked_rev: [...revs][0] };
  return `${JSON.stringify({ ...next, profiles }, null, 2)}\n`;
});

export function updateSandboxConfig(text: string, updates: SnapshotUpdate[]): string {
  return runSync(updateSandboxConfigEffect(text, updates));
}

/** Minimal line diff (LCS) for the dry-run sandbox.json preview. */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n"), b = after.split("\n");
  const lcs = a.map(() => new Array<number>(b.length + 1).fill(0));
  lcs.push(new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; }
    else if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) out.push(`+${b[j++]}`);
    else out.push(`-${a[i++]}`);
  }
  return out;
}

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

function shellQuote(argv: string[]): string {
  return argv.map((arg) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ");
}

/** The game's sandbox config file, as referenced by game.json `config.sandbox`. */
const sandboxConfigPath = (harnessRoot: string, gameId: string) => Effect.gen(function* () {
  const gameDir = join(harnessRoot, "games", gameId);
  const descriptor = (yield* fromSync(() => JSON.parse(readFileSync(join(gameDir, "game.json"), "utf8")))) as { config?: { sandbox?: unknown } };
  const ref = descriptor.config?.sandbox;
  const path = resolve(gameDir, typeof ref === "string" ? ref : "config/sandbox.json");
  if (!existsSync(path)) return yield* snapshotError(`${gameId}: sandbox config file not found: ${path}`);
  return path;
});

export const runSnapshotsEffect = (options: SnapshotOptions) => Effect.gen(function* () {
  const optionLog = options.log;
  const log = (line: string): Effect.Effect<void> => (optionLog ? Effect.sync(() => optionLog(line)) : Console.log(line));
  const harnessRoot = resolve(options.harnessRoot);
  const date = options.date ?? today();
  if (!/^\d{8}$/.test(date)) return yield* snapshotError(`--date must be YYYYMMDD, got ${date}`);
  if (options.checkout && options.games.length !== 1) return yield* snapshotError("--checkout applies to exactly one --game");
  const bundleScript = join(import.meta.dir, "build_image_bundle.sh");
  const stampScript = join(import.meta.dir, "content_stamp.sh");
  const mode = options.apply ? "APPLY" : "DRY RUN";
  const exec = (argv: string[], stream = false) => Effect.gen(function* () {
    yield* log(`${options.apply ? "$" : "would run:"} ${shellQuote(argv)}`);
    if (!options.apply) return "";
    const result = yield* fromPromise(() => options.runner(argv, { stream }));
    if (result.exitCode !== 0) return yield* snapshotError(`command failed (${result.exitCode}): ${shellQuote(argv)}\n${result.stderr.trim()}`);
    return result.stdout;
  });
  const allUpdates: Record<string, SnapshotUpdate[]> = {};

  for (const gameId of options.games) {
    const sandboxPath = yield* sandboxConfigPath(harnessRoot, gameId);
    const original = yield* fromSync(() => readFileSync(sandboxPath, "utf8"));
    const declared = Object.keys(((yield* fromSync(() => JSON.parse(original))) as { profiles?: Record<string, unknown> }).profiles ?? {});
    const profiles = options.profiles?.length ? options.profiles : declared;
    if (profiles.length === 0) return yield* snapshotError(`${gameId}: ${sandboxPath} declares no profiles`);
    for (const profile of profiles) if (!declared.includes(profile)) return yield* snapshotError(`${gameId}: unknown profile ${profile}`);

    // Profiles that share Dockerfile arguments share one bundle and context.
    const groups = new Map<string, { plan: Effect.Success<ReturnType<typeof bundlePlanEffect>>; profiles: string[]; bakedRev: string }>();
    for (const profile of profiles) {
      const plan = yield* bundlePlanEffect({ harnessRoot, gameId, profile, checkout: options.checkout });
      const key = `${plan.workspaceRoot}\0${plan.reportPath}`;
      const group = groups.get(key) ?? { plan, profiles: [], bakedRev: "" };
      group.profiles.push(profile);
      groups.set(key, group);
    }
    // Names are known before anything is built, so every bundle can bake the final sandbox.json.
    const planned: SnapshotUpdate[] = [];
    for (const group of groups.values()) {
      const head = yield* fromPromise(() => options.runner(["git", "-C", group.plan.checkout, "rev-parse", "--verify", "HEAD^{commit}"]));
      if (head.exitCode !== 0) return yield* snapshotError(`${gameId}: cannot read checkout HEAD at ${group.plan.checkout}: ${head.stderr.trim()}`);
      group.bakedRev = head.stdout.trim();
      for (const profile of group.profiles) {
        planned.push({ profile, snapshotName: `${gameId}-sandbox-${date}-${group.bakedRev.slice(0, 7)}-${profile}`, bakedRev: group.bakedRev });
      }
    }
    const finalConfig = yield* updateSandboxConfigEffect(original, planned);
    const bakedConfigPath = relative(join(harnessRoot, "games", gameId), sandboxPath);

    yield* log(`== ${gameId} (${mode}): profiles ${profiles.join(", ")}`);
    const updates: SnapshotUpdate[] = [];
    let current = original;
    let contextSource: string | undefined;
    let groupIndex = 0;
    for (const { plan, profiles: groupProfiles, bakedRev } of groups.values()) {
      const firstProfile = groupProfiles[0];
      invariant(firstProfile !== undefined, "every bundle group holds the profile that created it");
      const suffix = groups.size > 1 ? `-${++groupIndex}` : "";
      const bundle = join(options.workDir, `${plan.payloadDirectory}-${bakedRev.slice(0, 7)}${suffix}.tar.zst`);
      const extractDir = join(options.workDir, `${plan.payloadDirectory}-${bakedRev.slice(0, 7)}${suffix}`);
      const payload = join(extractDir, plan.payloadDirectory);
      const dockerfile = join(payload, "Dockerfile");

      if (options.apply) yield* fromSync(() => mkdirSync(options.workDir, { recursive: true }));
      yield* exec(["bash", bundleScript, "--harness-root", harnessRoot, "--game", gameId, "--profile", firstProfile,
        ...(options.checkout ? ["--checkout", options.checkout] : []),
        ...(options.tracedCompilers ? ["--traced-compilers", options.tracedCompilers] : []),
        ...(options.allowDisabledTraced ? ["--allow-disabled-traced"] : []),
        ...(options.extraRevsFile ? ["--extra-revs-file", options.extraRevsFile] : []), "--out", bundle], true);
      if (options.apply) yield* fromSync(() => { rmSync(extractDir, { recursive: true, force: true }); mkdirSync(extractDir, { recursive: true }); });
      yield* exec(["tar", "--use-compress-program=unzstd", "-xf", bundle, "-C", extractDir]);
      if (options.apply) {
        const packaged = (yield* fromSync(() => readFileSync(join(payload, "provenance", "baked-head.txt"), "utf8"))).trim();
        if (packaged !== bakedRev) return yield* snapshotError(`${gameId}: checkout moved during bundling (${bakedRev} -> ${packaged}); re-run`);
      }
      const args = { GAME_ID: gameId, WORKSPACE_ROOT: plan.workspaceRoot, REPORT_PATH: plan.reportPath, SNAPSHOT_BAKED_REV: bakedRev };
      yield* log(`${options.apply ? "pin" : "would pin"} ${dockerfile}: ${PINNED_ARGS.map((name) => `${name}=${args[name]}`).join(" ")}`);
      if (options.apply) {
        const pinned = yield* pinDockerfileArgsEffect(yield* fromSync(() => readFileSync(dockerfile, "utf8")), args);
        yield* fromSync(() => writeFileSync(dockerfile, pinned));
      }
      const qaRoot = join(payload, "build-orchestrator");
      const bakedConfig = join(qaRoot, "games", gameId, bakedConfigPath);
      yield* log(`${options.apply ? "bake" : "would bake"} the updated ${bakedConfigPath} into ${bakedConfig} and restamp ${qaRoot}/.qa-ready`);
      if (options.apply) {
        if (!existsSync(bakedConfig)) return yield* snapshotError(`${gameId}: bundle has no QA copy of ${bakedConfigPath} at ${bakedConfig}`);
        yield* fromSync(() => writeFileSync(bakedConfig, finalConfig));
      }
      const stamp = (yield* exec(["bash", stampScript, qaRoot, ".qa-ready"])).trim();
      if (options.apply) {
        if (!/^[0-9a-f]{64}$/.test(stamp)) return yield* snapshotError(`${gameId}: content_stamp.sh returned ${JSON.stringify(stamp)}`);
        yield* fromSync(() => {
          writeFileSync(join(qaRoot, ".qa-ready"), `${stamp}\n`);
          writeFileSync(join(payload, "provenance", "qa-stamp.txt"), `${stamp}\n`);
        });
      }

      for (const profile of groupProfiles) {
        const resources = (yield* bundlePlanEffect({ harnessRoot, gameId, profile, checkout: options.checkout })).resourceClass;
        const plannedUpdate = planned.find((update) => update.profile === profile);
        invariant(plannedUpdate !== undefined, "every grouped profile has a planned snapshot name");
        const snapshotName = plannedUpdate.snapshotName;
        yield* exec(["daytona", "snapshot", "create", snapshotName, "--dockerfile", dockerfile, "--context", payload,
          ...(resources.cpu ? ["--cpu", String(resources.cpu)] : []),
          ...(resources.memory_gib ? ["--memory", String(resources.memory_gib)] : []),
          ...(resources.disk_gib ? ["--disk", String(resources.disk_gib)] : [])], true);
        // Record each snapshot as soon as it exists, so a later failure leaves sandbox.json truthful.
        updates.push({ profile, snapshotName, bakedRev });
        current = yield* updateSandboxConfigEffect(original, updates);
        const written = current;
        if (options.apply) yield* fromSync(() => writeFileSync(sandboxPath, written));
      }
      contextSource ??= payload;
    }

    const diff = lineDiff(original, current).filter((line) => line.startsWith("+") || line.startsWith("-"));
    yield* log(`${options.apply ? "updated" : "would update"} ${sandboxPath}:`);
    for (const line of diff) yield* log(`  ${line}`);
    const context = join(harnessRoot, "games", gameId, "runtime", "images", "context", `daytona-${gameId}-image`);
    yield* log(`${options.apply ? "refresh" : "would refresh"} ${context} from ${contextSource}`);
    const source = contextSource;
    if (options.apply && source) {
      yield* fromSync(() => {
        rmSync(context, { recursive: true, force: true });
        mkdirSync(dirname(context), { recursive: true });
        cpSync(source, context, { recursive: true, verbatimSymlinks: true });
      });
    }
    allUpdates[gameId] = updates;
  }
  if (!options.apply) yield* log("Dry run: nothing executed. Re-run with --apply to bake.");
  return { updates: allUpdates };
});

export function runSnapshots(options: SnapshotOptions): Promise<{ updates: Record<string, SnapshotUpdate[]> }> {
  return runPromise(runSnapshotsEffect(options));
}

/** Run one command: piped output by default, the terminal for streamed commands. */
export const spawnCommandEffect = (argv: string[], options: { cwd?: string; stream?: boolean } = {}): Effect.Effect<CommandResult, Rejected> => Effect.gen(function* () {
  const child = yield* fromSync(() => Bun.spawn(argv, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdout: options.stream ? "inherit" : "pipe",
    stderr: options.stream ? "inherit" : "pipe",
  }));
  const [stdout, stderr] = options.stream
    ? ["", ""]
    : yield* fromPromise(() => Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()]));
  const exitCode = yield* fromPromise(() => child.exited);
  const result: CommandResult = { exitCode, stdout, stderr };
  return result;
});

/** Real runner: piped output by default, the terminal for streamed commands. */
export const spawnRunner: CommandRunner = (argv, options = {}) => runPromise(spawnCommandEffect(argv, options));

const USAGE = [
  "Usage: bun snapshot.ts --game ID[,ID] [--profile NAME[,NAME]] [--checkout PATH]",
  "  [--traced-compilers DIR] [--allow-disabled-traced] [--extra-revs-file FILE] [--work-dir DIR] [--date YYYYMMDD] [--harness-root PATH] [--apply]",
  "Dry run unless --apply. --traced-compilers (default games/<id>/runtime/tool-data/mwcc_native) holds",
  "<ver>/{mwcceppc.exe,lmgr326b.dll}, CAPABILITIES.json and validation/*.json; the bundle fails when the",
  "evidence gate disables a version worker-image.json requires, unless --allow-disabled-traced.",
].join("\n");

/** The options of the command line, or "help" for -h and --help. */
const parseArgs = (argv: string[]): Effect.Effect<SnapshotOptions | "help", SnapshotError> => Effect.gen(function* () {
  const list = (value: string) => value.split(",").map((s) => s.trim()).filter(Boolean);
  const options: SnapshotOptions = {
    harnessRoot: resolve(import.meta.dir, "../../../../.."),
    games: [],
    apply: false,
    workDir: join(tmpdir(), "decomp-snapshots"),
    runner: spawnRunner,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === undefined) break;
    const value = (): Effect.Effect<string, SnapshotError> => {
      const v = argv[++i];
      return v === undefined ? Effect.fail(snapshotError(`${flag} needs a value`)) : Effect.succeed(v);
    };
    switch (flag) {
      case "--game": options.games.push(...list(yield* value())); break;
      case "--profile": options.profiles = [...(options.profiles ?? []), ...list(yield* value())]; break;
      case "--checkout": options.checkout = resolve(yield* value()); break;
      case "--traced-compilers": options.tracedCompilers = resolve(yield* value()); break;
      case "--allow-disabled-traced": options.allowDisabledTraced = true; break;
      case "--extra-revs-file": options.extraRevsFile = resolve(yield* value()); break;
      case "--work-dir": options.workDir = resolve(yield* value()); break;
      case "--date": options.date = yield* value(); break;
      case "--harness-root": options.harnessRoot = resolve(yield* value()); break;
      case "--apply": options.apply = true; break;
      case "-h": case "--help": return "help";
      default: return yield* snapshotError(`unknown argument: ${flag}`);
    }
  }
  if (options.games.length === 0) return yield* snapshotError("--game is required");
  return options;
});

const main = Effect.gen(function* () {
  const options = yield* parseArgs(process.argv.slice(2));
  if (options === "help") return yield* Console.log(USAGE);
  yield* runSnapshotsEffect(options);
});

if (import.meta.main) {
  runPromise(main).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
