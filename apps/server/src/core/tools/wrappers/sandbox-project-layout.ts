import { posix } from "node:path";
import type { SandboxHandle } from "@server/core/job-queue/sandbox.js";
import { Data, Effect, Schema } from "effect"
import { fromPromise, type Rejected, runPromise, runSync } from "@server/core/shared/run"

const LAYOUT_PROBE_TIMEOUT_MS = 10_000;

const PROJECT_LAYOUT_SCRIPT = `
import json
from pathlib import Path, PurePosixPath

root = Path(".")
objdiff_path = root / "objdiff.json"
objdiff = json.loads(objdiff_path.read_text()) if objdiff_path.is_file() else {}
objdiff_units = objdiff.get("units", []) if isinstance(objdiff, dict) else []

def text(value):
    return value if isinstance(value, str) and value else None

def version_from_path(value):
    path = PurePosixPath(value) if text(value) else None
    parts = path.parts if path else ()
    return parts[1] if len(parts) >= 3 and parts[0] == "build" else None

version = None
for unit in objdiff_units:
    if not isinstance(unit, dict):
        continue
    version = version_from_path(unit.get("base_path")) or version_from_path(unit.get("target_path"))
    if version:
        break

report_paths = []
if version:
    report_paths.append(root / "build" / version / "report.json")
report_paths.extend(sorted((root / "build").glob("*/report.json")))
report_path = next((path for path in report_paths if path.is_file()), None)
if report_path is not None and version is None:
    version = report_path.parent.name
if version is None:
    raise SystemExit("could not determine the build version from objdiff.json or build/*/report.json")

report = json.loads(report_path.read_text()) if report_path is not None else {}
report_units = report.get("units", []) if isinstance(report, dict) else []
report_by_name = {
    unit.get("name"): unit
    for unit in report_units
    if isinstance(unit, dict) and text(unit.get("name"))
}

object_root = f"build/{version}/obj"
units = []
seen = set()
for unit in objdiff_units:
    if not isinstance(unit, dict):
        continue
    name = text(unit.get("name"))
    if not name:
        continue
    metadata = unit.get("metadata") if isinstance(unit.get("metadata"), dict) else {}
    report_unit = report_by_name.get(name, {})
    report_metadata = report_unit.get("metadata") if isinstance(report_unit.get("metadata"), dict) else {}
    source_path = text(metadata.get("source_path")) or text(report_metadata.get("source_path"))
    units.append({
        "name": name,
        "base_path": text(unit.get("base_path")),
        "target_path": text(unit.get("target_path")),
        "source_path": source_path,
    })
    seen.add(name)

for unit in report_units:
    if not isinstance(unit, dict):
        continue
    name = text(unit.get("name"))
    if not name or name in seen:
        continue
    metadata = unit.get("metadata") if isinstance(unit.get("metadata"), dict) else {}
    source_path = text(metadata.get("source_path"))
    object_stem = None
    if source_path:
        source = PurePosixPath(source_path)
        source_parts = source.parts[1:] if source.parts and source.parts[0] == "src" else source.parts
        object_stem = PurePosixPath(*source_parts).with_suffix("").as_posix()
    elif name.startswith("main/"):
        object_stem = name[len("main/"):]
    units.append({
        "name": name,
        "base_path": f"build/{version}/src/{object_stem}.o" if object_stem else None,
        "target_path": f"{object_root}/{object_stem}.o" if object_stem else None,
        "source_path": source_path,
    })

context_script = next((
    candidate.as_posix()
    for candidate in (Path("tools/m2ctx/m2ctx.py"), Path("tools/decompctx.py"))
    if candidate.is_file()
), None)
# The project's own include path, its middleware (libs/<lib>/include, as SMS's
# configure.py passes them), MSL in either layout, then the generated headers.
msl_roots = (Path("include/PowerPC_EABI_Support/Msl"), Path("libs/PowerPC_EABI_Support/include/PowerPC_EABI_Support/Msl"))
include_paths = [
    candidate.as_posix()
    for candidate in (
        Path("include"),
        *(sorted(path for path in Path("libs").glob("*/include")) if Path("libs").is_dir() else []),
        *[msl / part for msl in msl_roots for part in ("MSL_C/MSL_Common", "MSL_C++/MSL_Common")],
        Path(f"build/{version}/include"),
    )
    if candidate.is_dir()
]

print(json.dumps({
    "version": version,
    "report_path": report_path.relative_to(root).as_posix() if report_path is not None else f"build/{version}/report.json",
    "object_root": object_root,
    "asm_root": f"build/{version}/asm",
    "context_script": context_script,
    "include_paths": include_paths,
    "units": units,
}))
`.trim();

export const SandboxProjectUnit = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  basePath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  targetPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  sourcePath: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type SandboxProjectUnit = typeof SandboxProjectUnit.Type

export const SandboxProjectLayout = Schema.Struct({
  version: Schema.mutableKey(Schema.String),
  reportPath: Schema.mutableKey(Schema.String),
  objectRoot: Schema.mutableKey(Schema.String),
  asmRoot: Schema.mutableKey(Schema.String),
  contextScript: Schema.mutableKey(Schema.NullOr(Schema.String)),
  includePaths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  units: Schema.mutableKey(Schema.mutable(Schema.Array(SandboxProjectUnit)))
})
export type SandboxProjectLayout = typeof SandboxProjectLayout.Type

/** The sandbox project layout probe failed, or a layout cannot make a context command. */
export class SandboxProjectLayoutError extends Data.TaggedError("SandboxProjectLayoutError")<{ readonly message: string }> {}

const layoutError = (message: string) => new SandboxProjectLayoutError({ message });

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const safeRelativePath = (value: unknown): Effect.Effect<string | null, SandboxProjectLayoutError> => {
  if (typeof value !== "string" || !value) return Effect.succeed(null);
  if (posix.isAbsolute(value) || posix.normalize(value) !== value || value.split("/").some((part) => !part || part === "." || part === "..")) {
    return Effect.fail(layoutError(`layout probe returned an unsafe path: ${value}`));
  }
  return Effect.succeed(value);
};

const requiredPath = (value: unknown, label: string): Effect.Effect<string, SandboxProjectLayoutError> =>
  safeRelativePath(value).pipe(Effect.flatMap((path) => path ? Effect.succeed(path) : Effect.fail(layoutError(`layout probe returned no ${label}`))));

const parseUnit = (value: unknown): Effect.Effect<SandboxProjectUnit, SandboxProjectLayoutError> => Effect.gen(function* () {
  const unit = recordValue(value);
  if (!unit || typeof unit.name !== "string" || !unit.name) return yield* layoutError("layout probe returned an invalid unit");
  return {
    name: unit.name,
    basePath: yield* safeRelativePath(unit.base_path),
    targetPath: yield* safeRelativePath(unit.target_path),
    sourcePath: yield* safeRelativePath(unit.source_path),
  };
});

const parseLayout = (stdout: string): Effect.Effect<SandboxProjectLayout, SandboxProjectLayoutError> => Effect.gen(function* () {
  const json: unknown = yield* Effect.try({
    try: () => JSON.parse(stdout),
    catch: (error) => layoutError(error instanceof Error ? error.message : String(error)),
  });
  const raw = recordValue(json);
  if (!raw) return yield* layoutError("layout probe returned a non-object payload");
  const version = typeof raw.version === "string" ? raw.version : "";
  if (!/^[A-Za-z0-9_.-]+$/.test(version) || version === "." || version === "..") {
    return yield* layoutError(`layout probe returned an invalid build version: ${version}`);
  }
  const reportPath = yield* requiredPath(raw.report_path, "report path");
  const objectRoot = yield* requiredPath(raw.object_root, "object root");
  const asmRoot = yield* requiredPath(raw.asm_root, "assembly root");
  if (objectRoot !== `build/${version}/obj` || asmRoot !== `build/${version}/asm`) {
    return yield* layoutError("layout probe returned roots that do not match its build version");
  }
  const contextScript = yield* safeRelativePath(raw.context_script);
  if (contextScript !== null && contextScript !== "tools/m2ctx/m2ctx.py" && contextScript !== "tools/decompctx.py") {
    return yield* layoutError(`layout probe returned an unsupported context script: ${contextScript}`);
  }
  const includePaths = Array.isArray(raw.include_paths)
    ? yield* Effect.forEach(raw.include_paths, (path) => requiredPath(path, "include path"))
    : [];
  const units = Array.isArray(raw.units) ? yield* Effect.forEach(raw.units, parseUnit) : [];
  return { version, reportPath, objectRoot, asmRoot, contextScript, includePaths, units };
});

/** Probe the checkout's build layout in the sandbox; a failed probe or a bad payload fails with SandboxProjectLayoutError. */
export const resolveSandboxProjectLayoutEffect = (
  handle: SandboxHandle,
  workspaceRoot: string,
): Effect.Effect<SandboxProjectLayout, SandboxProjectLayoutError | Rejected> => Effect.gen(function* () {
  const result = yield* fromPromise(() => handle.exec(
    ["python3", "-c", PROJECT_LAYOUT_SCRIPT],
    { cwd: workspaceRoot, timeoutMs: LAYOUT_PROBE_TIMEOUT_MS },
  ));
  if (result.exitCode !== 0) {
    return yield* layoutError(result.stderr.trim() || `sandbox project layout probe exited ${result.exitCode}`);
  }
  return yield* parseLayout(result.stdout).pipe(
    Effect.mapError((error) => layoutError(`invalid sandbox project layout: ${error.message}`)),
  );
});

export function resolveSandboxProjectLayout(
  handle: SandboxHandle,
  workspaceRoot: string,
): Promise<SandboxProjectLayout> {
  return runPromise(resolveSandboxProjectLayoutEffect(handle, workspaceRoot));
}

export function unitForObjectPath(layout: SandboxProjectLayout, objectPath: string): SandboxProjectUnit | null {
  const targetPath = `${layout.objectRoot}/${objectPath}`;
  return layout.units.find((unit) => unit.targetPath === targetPath) ?? null;
}

export function unitForTranslationUnit(layout: SandboxProjectLayout, input: string): SandboxProjectUnit | null {
  const inputExtension = posix.extname(input);
  const inputStem = inputExtension ? input.slice(0, -inputExtension.length) : input;
  return layout.units.find((unit) => {
    const sourcePath = unit.sourcePath;
    const sourceExtension = sourcePath ? posix.extname(sourcePath) : "";
    const sourceStem = sourcePath && sourceExtension ? sourcePath.slice(0, -sourceExtension.length) : sourcePath;
    const sourceWithoutRoot = sourceStem?.startsWith("src/") ? sourceStem.slice(4) : sourceStem;
    const targetRelative = unit.targetPath?.startsWith(`${layout.objectRoot}/`)
      ? unit.targetPath.slice(layout.objectRoot.length + 1, -2)
      : null;
    return input === unit.name || inputStem === sourceStem || inputStem === sourceWithoutRoot || inputStem === targetRelative;
  }) ?? null;
}

/** The command that writes the checkout's type context, or why this layout cannot make one. */
export const contextGenerationCommandEffect = (
  layout: SandboxProjectLayout,
  sourcePath: string | null,
  outputPath = "build/ctx.c",
): Effect.Effect<string[], SandboxProjectLayoutError> => {
  if (layout.contextScript === "tools/m2ctx/m2ctx.py") {
    return Effect.succeed(["python3", layout.contextScript, "--quiet", "--preprocessor"]);
  }
  if (layout.contextScript === "tools/decompctx.py") {
    if (!sourcePath) return Effect.fail(layoutError("tools/decompctx.py requires a source file, but the project layout has none"));
    const includeArgs = layout.includePaths.flatMap((path) => ["-I", path]);
    if (!includeArgs.length) return Effect.fail(layoutError("tools/decompctx.py requires at least one include directory"));
    return Effect.succeed(["python3", layout.contextScript, sourcePath, "-o", outputPath, ...includeArgs]);
  }
  return Effect.fail(layoutError("the project has no supported context generation script"));
};

export function contextGenerationCommand(layout: SandboxProjectLayout, sourcePath: string | null, outputPath = "build/ctx.c"): string[] {
  return runSync(contextGenerationCommandEffect(layout, sourcePath, outputPath));
}
