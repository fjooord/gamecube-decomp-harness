import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Effect } from "effect";
import { fromSync, runSync } from "@server/core/shared/run";
import { GameConfigError } from "./errors.js";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const readObject = Effect.fn("readObject")(function* (path: string) {
  const value: unknown = yield* fromSync(() => JSON.parse(readFileSync(path, "utf8")));
  if (!isObject(value)) return yield* new GameConfigError({ message: `Expected JSON object in ${path}` });
  return value;
});

export const readGameDescriptorConfigEffect = Effect.fn("readGameDescriptorConfig")(function* (path: string) {
  const value = yield* readObject(path);
  const files = value.config;
  if (files === undefined) return value;
  if (!isObject(files)) return yield* new GameConfigError({ message: `Expected config references in ${path}` });
  const resolved: Record<string, unknown> = { ...value };
  for (const [section, reference] of Object.entries(files)) {
    if (!["build", "sandbox", "tools"].includes(section)) continue;
    if (typeof reference !== "string" || !reference.trim()) {
      return yield* new GameConfigError({ message: `Invalid config.${section} reference in ${path}` });
    }
    const key = section === "build" ? "validation" : section;
    const inline = value[key];
    resolved[key] = {
      ...(yield* readObject(resolve(dirname(path), reference))),
      ...(isObject(inline) ? inline : {}),
    };
  }
  return resolved;
});

/** Referenced configuration and its relative paths are rooted at the game directory. */
export function readGameDescriptorConfig(path: string): Record<string, unknown> {
  return runSync(readGameDescriptorConfigEffect(path));
}

/** Game-owned paths always use the configured grouped layout. */
export function gameLayoutPath(gameDir: string, relativePath: string): string {
  return resolve(gameDir, relativePath);
}

export const readGameConfigWithLocalEffect = Effect.fn("readGameConfigWithLocal")(function* (path: string) {
  const base = yield* readGameDescriptorConfigEffect(path);
  const localPath = gameLayoutPath(dirname(path), "config/local.json");
  if (!existsSync(localPath)) return base;
  const local = yield* readObject(localPath);
  if (local.id !== undefined && local.id !== base.id) {
    return yield* new GameConfigError({ message: `Local game override ${localPath} has a different id` });
  }
  const merged: Record<string, unknown> = { ...base, ...local };
  for (const key of ["validation", "tools"]) {
    const first = base[key];
    const second = local[key];
    if (second !== undefined && !isObject(second)) {
      return yield* new GameConfigError({ message: `Invalid ${key} in ${localPath}` });
    }
    merged[key] = { ...(isObject(first) ? first : {}), ...(second ?? {}) };
  }
  return merged;
});

export function readGameConfigWithLocal(path: string): Record<string, unknown> {
  return runSync(readGameConfigWithLocalEffect(path));
}
