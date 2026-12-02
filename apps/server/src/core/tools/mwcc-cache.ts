import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Config, Data, Effect, Option } from "effect";
import { fromSync, type Rejected, runSync, withEnv } from "@server/core/shared/run";

export const DEFAULT_MWCC_CACHE_DIR = "/tmp/mwcc-objcache-shared";
export const MWCC_CACHE_MODES = ["off", "verify", "on"] as const;

export type MwccCacheMode = (typeof MWCC_CACHE_MODES)[number];

export interface MwccCacheSettings {
  cacheDir: string;
  mode: MwccCacheMode;
}

interface MwccCacheInstallOptions {
  installerPath?: string;
  pythonCommand?: string;
  settings?: MwccCacheSettings;
  shimPath?: string;
}

interface MwccCacheWrapperOptions extends MwccCacheSettings {
  pythonCommand?: string;
  realWiboPath: string;
  shimPath: string;
}

/** The MWCC cache mode is invalid, the wrapper cannot be made, or the install failed. */
export class MwccCacheError extends Data.TaggedError("MwccCacheError")<{ readonly message: string }> {}

const INSTALL_MARKER = "# Installed by install_mwcc_cache.py (MWCC object cache).";

function packageRoot(): string {
  return fileURLToPath(new URL("../../../../..", import.meta.url));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const selectMwccCacheModeEffect = (value: string | undefined): Effect.Effect<MwccCacheMode, MwccCacheError> => {
  const selected = value?.trim() || "off";
  const mode = MWCC_CACHE_MODES.find((candidate) => candidate === selected);
  return mode !== undefined
    ? Effect.succeed(mode)
    : Effect.fail(new MwccCacheError({ message: `Invalid ORCH_MWCC_CACHE ${JSON.stringify(value)}; expected one of ${MWCC_CACHE_MODES.join(", ")}` }));
};

export function selectMwccCacheMode(value: string | undefined): MwccCacheMode {
  return runSync(selectMwccCacheModeEffect(value));
}

const envValue = (name: string): Effect.Effect<string | undefined, Config.ConfigError> =>
  Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined));

/** The cache settings from Config: MWCC_CACHE_DIR and ORCH_MWCC_CACHE. */
const mwccCacheSettingsEffect: Effect.Effect<MwccCacheSettings, MwccCacheError | Config.ConfigError> = Effect.gen(function* () {
  const cacheDir = (yield* envValue("MWCC_CACHE_DIR"))?.trim() || DEFAULT_MWCC_CACHE_DIR;
  const mode = yield* selectMwccCacheModeEffect(yield* envValue("ORCH_MWCC_CACHE"));
  return { cacheDir, mode };
});

/** The cache settings from `env`, or from the process environment when none is given. */
export function resolveMwccCacheSettings(env?: Record<string, string | undefined>): MwccCacheSettings {
  return runSync(env === undefined ? mwccCacheSettingsEffect : mwccCacheSettingsEffect.pipe(withEnv(env)));
}

const mwccCacheWrapperScriptEffect = (options: MwccCacheWrapperOptions): Effect.Effect<string, MwccCacheError> => {
  if (options.mode === "off") return Effect.fail(new MwccCacheError({ message: "Cannot generate an MWCC cache wrapper when ORCH_MWCC_CACHE is off" }));
  const verifyLine = options.mode === "verify" ? "export MWCC_CACHE_VERIFY='1'" : "unset MWCC_CACHE_VERIFY";
  return Effect.succeed([
    "#!/bin/sh",
    INSTALL_MARKER,
    `export MWCC_CACHE_DIR=${shellQuote(options.cacheDir)}`,
    `export MWCC_CACHE_REAL_WIBO=${shellQuote(options.realWiboPath)}`,
    verifyLine,
    `exec ${shellQuote(options.pythonCommand ?? "python3")} ${shellQuote(options.shimPath)} "$@"`,
    "",
  ].join("\n"));
}

export function mwccCacheWrapperScript(options: MwccCacheWrapperOptions): string {
  return runSync(mwccCacheWrapperScriptEffect(options));
}

function isInstalledCacheShim(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const [, marker] = readFileSync(path, "utf8").split(/\r?\n/, 2);
    return marker === INSTALL_MARKER;
  } catch {
    return false;
  }
}

/**
 * Install the cache through the canonical Python installer, then replace its
 * copied Python payload with the small environment-pinning wrapper Ninja uses.
 */
const installMwccCacheShimEffect = (
  worktreeDir: string,
  options: MwccCacheInstallOptions,
): Effect.Effect<boolean, MwccCacheError | Config.ConfigError | Rejected> => Effect.gen(function* () {
  const settings = options.settings ?? (yield* mwccCacheSettingsEffect);
  if (settings.mode === "off") return false;

  const wiboPath = resolve(worktreeDir, "build/tools/wibo");
  const realWiboPath = resolve(worktreeDir, "build/tools/wibo-real");
  if (existsSync(realWiboPath)) {
    if (!existsSync(wiboPath) || isInstalledCacheShim(wiboPath)) {
      yield* fromSync(() => {
        rmSync(wiboPath, { force: true, recursive: true });
        renameSync(realWiboPath, wiboPath);
      });
    } else {
      yield* fromSync(() => rmSync(realWiboPath, { force: true, recursive: true }));
    }
  }
  if (!existsSync(wiboPath)) return yield* new MwccCacheError({ message: `Cannot install MWCC cache: seeded wibo is missing at ${wiboPath}` });

  const toolsDir = resolve(packageRoot(), "toolpacks/gamecube-decomp/_impl/gamecube/tools");
  const installerPath = options.installerPath ?? resolve(toolsDir, "install_mwcc_cache.py");
  const shimPath = options.shimPath ?? resolve(toolsDir, "mwcc_objcache.py");
  const pythonCommand = options.pythonCommand ?? "python3";
  const installed = spawnSync(pythonCommand, [installerPath, worktreeDir], {
    cwd: worktreeDir,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (installed.error || installed.status !== 0) {
    const detail = installed.error?.message ?? installed.stderr?.trim() ?? installed.stdout?.trim() ?? `exit ${installed.status}`;
    return yield* new MwccCacheError({ message: `MWCC cache installer failed for ${worktreeDir}: ${detail}` });
  }

  const script = yield* mwccCacheWrapperScriptEffect({ ...settings, pythonCommand, realWiboPath, shimPath });
  yield* fromSync(() => {
    writeFileSync(wiboPath, script);
    chmodSync(wiboPath, 0o755);
  });
  return true;
});

/**
 * Install the cache through the canonical Python installer, then replace its
 * copied Python payload with the small environment-pinning wrapper Ninja uses.
 */
export function installMwccCacheShim(worktreeDir: string, options: MwccCacheInstallOptions = {}): boolean {
  return runSync(installMwccCacheShimEffect(worktreeDir, options));
}
