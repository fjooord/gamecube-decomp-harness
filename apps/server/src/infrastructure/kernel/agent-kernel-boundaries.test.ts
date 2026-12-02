import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { runMeleeTranscriptBackfill } from "./bridge/transcript-backfill.js";

type PackageJson = {
  name?: string;
  scripts?: Record<string, string>;
  workspaces?: string[];
  dependencies?: Record<string, string>;
  exports?: Record<string, string> | string;
  compilerOptions?: {
    paths?: Record<string, string[]>;
  };
};

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const selfPath = fileURLToPath(import.meta.url);
const vendoredKernelRoot = join(repoRoot, "packages", "agent-kernel");
const coreRoot = join(repoRoot, "..", "..", "codecaine", "core");
const chosenKernelRoot = join(coreRoot, "agent-kernel");
const chosenViewerRoot = join(coreRoot, "trace-viewer");
const docsKernelRoot = join(repoRoot, "ai_docs", "agent-kernel");

// Each package and the Core member folder that holds it.
const expectedKernelPackages = {
  "@codecaine-ai/agent-kernel-db": chosenKernelRoot,
  "@codecaine-ai/agent-kernel": chosenKernelRoot,
  "@codecaine-ai/agent-kernel-protocol": chosenKernelRoot,
  "@codecaine-ai/agent-kernel-viewer-core": chosenViewerRoot,
  "@codecaine-ai/agent-kernel-viewer-shell": chosenViewerRoot,
  "@codecaine-ai/agent-kernel-viewer-ui": chosenViewerRoot,
} as const;
const kernelPrefix = "@codecaine-ai/agent-kernel";
const appManifests = ["apps/server/package.json", "apps/frontend/package.json"] as const;

function repoRelative(path: string): string {
  const rel = relative(repoRoot, path);
  return rel || ".";
}

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isIgnoredDir(path: string): boolean {
  const rel = repoRelative(path);
  const parts = rel.split(sep);
  if (parts.includes("node_modules") || parts.includes(".git") || parts.includes("dist")) return true;
  if (parts.includes("references") && parts.includes("gc-decomp-harness")) return true;
  if (parts[0] === "games" && parts.includes("checkout")) return true;
  if (parts[0] === ".decomp-orchestrator-state" || parts[0] === ".pi-sessions" || parts[0] === ".pi-agent") return true;
  return false;
}

function walkSourceFiles(start: string, results: string[] = [], seenRealDirs = new Set<string>()): string[] {
  if (!existsSync(start) || isIgnoredDir(start) || start === selfPath) return results;

  const lst = lstatSync(start);
  if (lst.isSymbolicLink()) {
    const followed = statSync(start);
    if (followed.isFile()) {
      if (/\.(?:ts|tsx|mts|cts)$/.test(start)) results.push(start);
      return results;
    }
    if (!followed.isDirectory()) return results;
    const real = realpathSync(start);
    if (seenRealDirs.has(real)) return results;
    seenRealDirs.add(real);
    for (const entry of readdirSync(start)) {
      if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
      walkSourceFiles(join(start, entry), results, seenRealDirs);
    }
    return results;
  }

  if (lst.isFile()) {
    if (/\.(?:ts|tsx|mts|cts)$/.test(start)) results.push(start);
    return results;
  }

  if (!lst.isDirectory()) return results;
  const real = realpathSync(start);
  if (seenRealDirs.has(real)) return results;
  seenRealDirs.add(real);
  for (const entry of readdirSync(start)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    walkSourceFiles(join(start, entry), results, seenRealDirs);
  }
  return results;
}

function exportedSpecifiers(packageJsonPath: string): Set<string> {
  const pkg = readJson(packageJsonPath);
  const specifiers = new Set<string>();
  if (!pkg.name?.startsWith(kernelPrefix)) return specifiers;

  if (!pkg.exports || typeof pkg.exports === "string") {
    specifiers.add(pkg.name);
    return specifiers;
  }

  for (const key of Object.keys(pkg.exports)) {
    if (key === ".") {
      specifiers.add(pkg.name);
    } else if (key.startsWith("./")) {
      specifiers.add(`${pkg.name}/${key.slice(2)}`);
    }
  }
  return specifiers;
}

function collectBoundaryFailures(): string[] {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(message);
  const assert = (condition: unknown, message: string) => {
    if (!condition) fail(message);
  };

  const rootPackage = readJson(join(repoRoot, "package.json"));
  assert(
    !rootPackage.workspaces?.some(
      (workspace) => workspace.startsWith("packages/agent-kernel") || workspace.startsWith("ai_docs/agent-kernel"),
    ),
    "the standalone harness must not make agent-kernel a nested workspace source",
  );

  const corePackage = readJson(join(coreRoot, "package.json"));
  assert(
    !corePackage.workspaces?.some((workspace) => workspace.includes("gamecube-decomp-harness")),
    "the standalone harness must not become a Core workspace member",
  );

  for (const tsconfigPath of ["tsconfig.base.json", "apps/frontend/tsconfig.json", "apps/server/tsconfig.json"]) {
    const absolutePath = join(repoRoot, tsconfigPath);
    if (!existsSync(absolutePath)) continue;
    const paths = readJson(absolutePath).compilerOptions?.paths ?? {};
    for (const [alias, targets] of Object.entries(paths)) {
      if (!alias.startsWith(kernelPrefix)) continue;
      for (const target of targets) {
        const normalizedTarget = target.split("\\").join("/");
        assert(
          (normalizedTarget.includes("codecaine/core/agent-kernel/packages/") ||
            normalizedTarget.includes("codecaine/core/trace-viewer/packages/")) &&
            !normalizedTarget.includes("packages/agent-kernel/packages/"),
          `${tsconfigPath} must resolve ${alias} through linked node_modules or ../../codecaine/core, got ${target}`,
        );
      }
    }
  }

  assert(!entryExists(vendoredKernelRoot), "vendored packages/agent-kernel must not exist, including as a symlink");
  assert(existsSync(chosenKernelRoot), "the live sibling ../../codecaine/core/agent-kernel must exist");
  assert(existsSync(join(chosenKernelRoot, "packages")), "the live sibling ../../codecaine/core/agent-kernel/packages must exist");

  const chosenRealRoot = existsSync(chosenKernelRoot) ? realpathSync(chosenKernelRoot) : "";
  for (const [packageName, memberRoot] of Object.entries(expectedKernelPackages)) {
    const installed = join(repoRoot, "node_modules", packageName);
    assert(entryExists(installed), `node_modules/${packageName} must be installed (apps/server/scripts/link-core.sh)`);
    if (!entryExists(installed) || !existsSync(memberRoot)) continue;
    assert(lstatSync(installed).isSymbolicLink(), `node_modules/${packageName} must be a symlink`);
    assert(
      realpathSync(installed).startsWith(`${realpathSync(memberRoot)}${sep}`),
      `node_modules/${packageName} must resolve inside ${repoRelative(memberRoot)}`,
    );
  }
  assert(existsSync(docsKernelRoot), "ai_docs/agent-kernel must resolve to the live sibling");
  if (existsSync(docsKernelRoot) && chosenRealRoot) {
    assert(lstatSync(docsKernelRoot).isSymbolicLink(), "ai_docs/agent-kernel must remain a reference symlink");
    assert(
      realpathSync(docsKernelRoot) === chosenRealRoot,
      "ai_docs/agent-kernel must point to the live sibling ../../codecaine/core/agent-kernel",
    );
  }

  const chosenPackageDirs = new Map<string, string>();
  for (const memberRoot of new Set(Object.values(expectedKernelPackages))) {
    const packageRoot = join(memberRoot, "packages");
    const memberRealRoot = existsSync(memberRoot) ? realpathSync(memberRoot) : "";
    for (const entry of existsSync(packageRoot) ? readdirSync(packageRoot) : []) {
      const manifest = join(packageRoot, entry, "package.json");
      if (!existsSync(manifest)) continue;
      const packageName = readJson(manifest).name;
      if (!packageName || expectedKernelPackages[packageName as keyof typeof expectedKernelPackages] !== memberRoot) continue;
      const realDir = realpathSync(dirname(manifest));
      if (!realDir.startsWith(`${memberRealRoot}${sep}packages${sep}`)) {
        fail(`${packageName} is outside the chosen Core source: ${repoRelative(manifest)} -> ${realDir}`);
        continue;
      }
      chosenPackageDirs.set(packageName, dirname(manifest));
    }
  }

  for (const [packageName, memberRoot] of Object.entries(expectedKernelPackages)) {
    assert(chosenPackageDirs.has(packageName), `${packageName} must be present under ${repoRelative(memberRoot)}/packages`);
  }

  // The apps reach Core only through the postinstall links: a link: or file:
  // dependency on a Core package cannot install from a clean clone.
  for (const manifestPath of appManifests) {
    const dependencies = readJson(join(repoRoot, manifestPath)).dependencies ?? {};
    for (const [packageName, spec] of Object.entries(dependencies)) {
      assert(
        !packageName.startsWith("@codecaine-ai/"),
        `${manifestPath} must not declare ${packageName} (${spec}); apps/server/scripts/link-core.sh links it from codecaine/core`,
      );
    }
  }
  assert(rootPackage.scripts?.postinstall === "sh apps/server/scripts/link-core.sh", "the root postinstall must run apps/server/scripts/link-core.sh");

  const harnessNeedles = ["@decomp-orchestrator/", "gamecube-decomp-harness", "apps/frontend", "apps/server"];
  for (const file of [chosenKernelRoot, chosenViewerRoot].flatMap((root) => walkSourceFiles(join(root, "packages")))) {
    const text = readFileSync(file, "utf8");
    for (const needle of harnessNeedles) {
      if (text.includes(needle)) fail(`kernel source must not import or reference harness path ${needle}: ${repoRelative(file)}`);
    }
  }

  const allowedSpecifiers = new Set<string>();
  for (const manifestPath of chosenPackageDirs.values()) {
    for (const specifier of exportedSpecifiers(join(manifestPath, "package.json"))) {
      allowedSpecifiers.add(specifier);
    }
  }
  assert(
    allowedSpecifiers.has("@codecaine-ai/agent-kernel/transcript-recovery"),
    "the live kernel must export @codecaine-ai/agent-kernel/transcript-recovery",
  );

  const importPattern = /(?:from\s+|import\s*\(|require\s*\()\s*["'](@codecaine-ai\/agent-kernel(?:-[a-z-]+)?(?:\/[^"']*)?)["']/g;
  const directPathImportPattern =
    /(?:from\s+|import\s*\(|require\s*\()\s*["'][^"']*(?:ai_docs\/agent-kernel|vendor\/agent-kernel\/packages\/|packages\/agent-kernel\/packages\/|agent-kernel\/packages\/)[^"']*["']/;
  const appRoots = ["apps", "tests"].map((root) => join(repoRoot, root));
  const observedSpecifiers = new Set<string>();

  for (const root of appRoots) {
    for (const file of walkSourceFiles(root)) {
      const text = readFileSync(file, "utf8");
      if (directPathImportPattern.test(text)) {
        fail(`app code must use ${kernelPrefix}* package exports instead of direct kernel paths: ${repoRelative(file)}`);
      }

      let match: RegExpExecArray | null;
      while ((match = importPattern.exec(text))) {
        const specifier = match[1] ?? "";
        observedSpecifiers.add(specifier);
        assert(allowedSpecifiers.has(specifier), `unknown or unexported ${kernelPrefix} import ${specifier} in ${repoRelative(file)}`);
      }
    }
  }

  assert(
    observedSpecifiers.has("@codecaine-ai/agent-kernel/transcript-recovery"),
    "the bridge must use the compatible live @codecaine-ai/agent-kernel/transcript-recovery boundary",
  );

  return failures;
}

describe("agent-kernel package boundaries", () => {
  test("exports the Melee transcript backfill stub", () => expect(runMeleeTranscriptBackfill).toBeFunction());

  test("keeps the harness on package exports and the kernel source isolated", () => {
    expect(collectBoundaryFailures()).toEqual([]);
  });
});
