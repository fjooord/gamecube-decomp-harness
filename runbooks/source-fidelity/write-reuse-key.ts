import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { createHash } from "crypto";
import { Console, Effect } from "effect";
import { computeReportReuseKey, reportRunOptionsForGame } from "../../apps/server/src/core/validation/report/run.ts";
import { resolveGameEffect } from "../../apps/server/src/core/game-registry/resolver.ts";
import { fromSync, runPromise } from "../../apps/server/src/core/shared/run.ts";
const ROOT = "/Users/Ford/Github Repos/Codecaine/gamecube-decomp-harness";
const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const main = Effect.gen(function* () {
  const game = yield* resolveGameEffect({ gameId: "sms", orchestratorRoot: ROOT });
  const opts = reportRunOptionsForGame(game);
  const repoRoot = game.repoRoot;
  const dolConfigPath = opts.dolConfigPath ?? "config/GMSJ01/config.yml";
  const head = (yield* fromSync(() => Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD"], { cwd: repoRoot }))).stdout.toString().trim();
  const buildNinja = yield* fromSync(() => readFileSync(resolve(repoRoot, "build.ninja")));
  const dolConfig = yield* fromSync(() => readFileSync(resolve(repoRoot, dolConfigPath)));
  const meta = { buildNinjaSha256: sha(buildNinja), dolConfigSha256: sha(dolConfig), headCommit: head, key: computeReportReuseKey({ buildNinja, dolConfig, headCommit: head }), version: 1 };
  const out = resolve(repoRoot, "build/GMSJ01/report.reuse-key.json");
  if (process.argv.includes("--write")) yield* fromSync(() => writeFileSync(out, JSON.stringify(meta, null, 2) + "\n"));
  yield* Console.log({ head: head.slice(0, 8), dolConfigPath, key: meta.key.slice(0, 12), written: process.argv.includes("--write"), out });
});
runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
