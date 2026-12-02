import { Schema } from "effect"

/** Upstream CI formatting policy; unset when the game's CI does not enforce clang-format. */
export const GameFormattingConfig = Schema.Struct({
  /** Exact clang-format version upstream CI pins (also baked into the game's sandbox image). */
  clangFormatVersion: Schema.mutableKey(Schema.String)
})
export type GameFormattingConfig = typeof GameFormattingConfig.Type

/** Upstream CI map-symbol validation; unset when the game has no linker-map validator. */
export const GameSymbolCheckConfig = Schema.Struct({
  /** Checkout-relative CI driver, e.g. `tools/check-changed-symbol-order.py`; the sandbox runs the checkout's own copy. */
  script: Schema.mutableKey(Schema.String),
  /** Checkout-relative linker map the validator reads, e.g. `orig/GMSJ01/files/mario.MAP`; baked into the sandbox image. */
  map: Schema.mutableKey(Schema.String)
})
export type GameSymbolCheckConfig = typeof GameSymbolCheckConfig.Type

export const GameBuildValidation = Schema.Struct({
  reportPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  formatting: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(GameFormattingConfig))),
  symbolCheck: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(GameSymbolCheckConfig)))
})
export type GameBuildValidation = typeof GameBuildValidation.Type

export interface GameBuildLayout {
  version: string;
  buildDir: string;
  configDir: string;
  objectPathForSource(sourcePath: string): string;
  /**
   * Object path for a report unit (`<module>/<object>`). dtk-template names
   * objects after the unit, so this holds when configure remaps a source
   * directory (e.g. `libs/<lib>/src/...`) and `objectPathForSource` does not.
   */
  objectPathForUnit(unit: string): string | null;
  symbolsTxtPath: string;
  splitsTxtPath: string;
  objRoot: string;
  asmRoot: string;
}

const DEFAULT_VERSION = "GALE01";

function reportVersion(reportPath: string | undefined): string {
  if (!reportPath) return DEFAULT_VERSION;
  const parts = reportPath.replaceAll("\\", "/").split("/").filter(Boolean);
  const reportIndex = parts.lastIndexOf("report.json");
  return reportIndex > 0 ? parts[reportIndex - 1]! : DEFAULT_VERSION;
}

function normalizeRepoPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function gameBuildLayout(validation?: GameBuildValidation | null): GameBuildLayout {
  const version = reportVersion(validation?.reportPath);
  const buildDir = `build/${version}`;
  const configDir = `config/${version}`;
  return {
    version,
    buildDir,
    configDir,
    objectPathForSource(sourcePath: string): string {
      const normalized = normalizeRepoPath(sourcePath);
      const withoutExtension = normalized.replace(/\.[^/.]+$/, "");
      return `${buildDir}/${withoutExtension}.o`;
    },
    objectPathForUnit(unit: string): string | null {
      const objectName = normalizeRepoPath(unit).split("/").slice(1).join("/");
      // Report units never carry a source extension; anything else is not a unit name.
      if (!objectName || /\.[^/.]+$/.test(objectName)) return null;
      return `${buildDir}/src/${objectName}.o`;
    },
    symbolsTxtPath: `${configDir}/symbols.txt`,
    splitsTxtPath: `${configDir}/splits.txt`,
    objRoot: `${buildDir}/obj`,
    asmRoot: `${buildDir}/asm`,
  };
}
