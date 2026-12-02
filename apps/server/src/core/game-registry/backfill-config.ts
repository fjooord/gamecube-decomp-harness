import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { runSync } from "@server/core/shared/run";
import { readObject } from "./config.js";
import { GameConfigError } from "./errors.js";
import type { GlobalArgs } from "./runtime-options";

const STRING_KEYS = [["provider", "--provider"], ["model", "--model"], ["thinkingLevel", "--thinking-level"]] as const;
const COUNT_KEYS = [["concurrency", "--concurrency"], ["limit", "--limit"], ["agentTimeoutSeconds", "--agent-timeout-seconds"]] as const;

export const applyBackfillConfigEffect = Effect.fn("applyBackfillConfig")(function* (
  gameDir: string,
  globals: GlobalArgs,
  args: Map<string, string | true>,
  argv: string[],
) {
  const path = resolve(gameDir, "config/backfill.json");
  if (!existsSync(path)) return;
  const config = yield* readObject(path);
  if (config.schemaVersion !== 1) return yield* new GameConfigError({ message: `Unsupported backfill config: ${path}` });
  for (const [key, flag] of STRING_KEYS) {
    const value = config[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) return yield* new GameConfigError({ message: `Invalid backfill ${key}` });
    if (!argv.includes(flag)) globals[key] = value;
  }
  for (const [key, flag] of COUNT_KEYS) {
    const value = config[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      return yield* new GameConfigError({ message: `Invalid backfill ${key}` });
    }
    if (key === "agentTimeoutSeconds") {
      if (!argv.includes(flag)) globals.agentTimeoutSeconds = value;
    } else if (!args.has(flag)) args.set(flag, String(value));
  }
});

/** Game-owned defaults apply only to kg2-backfill; explicit CLI flags win. */
export function applyBackfillConfig(gameDir: string, globals: GlobalArgs, args: Map<string, string | true>, argv: string[]): void {
  runSync(applyBackfillConfigEffect(gameDir, globals, args, argv));
}
