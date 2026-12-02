import { remoteBuildsEnabledEffect } from "@server/core/validation/build/execution.js";
export { closeKernelRuntimeForTests, fetchServer, serveServer } from "@server/infrastructure/http/server";
import { resolve } from "node:path";
import { resolveGameEffect } from "@server/core/game-registry/resolver.js";
import { reconcileSyncStartup, serveServer } from "@server/infrastructure/http/server";
import { configureGlobalCompileJobserver, GLOBAL_COMPILE_SLOTS_ENV } from "@server/infrastructure/shell/global-compile-jobserver";
import { loadLocalEnv } from "@server/infrastructure/env";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Config, Effect, Option } from "effect";

const main = Effect.gen(function* () {
  // Sync validation and sandbox checks call Daytona in-process, so the server needs the same env as the job runner.
  yield* fromSync(() => loadLocalEnv());
  let localEnvPath: string | undefined;
  if (Option.isNone(yield* Config.option(Config.String(GLOBAL_COMPILE_SLOTS_ENV)))) {
    localEnvPath = yield* resolveGameEffect({ orchestratorRoot: resolve(import.meta.dir, "../../.."), useDefaultGame: true }).pipe(
      Effect.map((game) => game.localEnvPath),
      // The server can still run with explicit path overrides when no default game resolves.
      Effect.catchCause(() => Effect.succeed(undefined)),
    );
  }
  if (!(yield* remoteBuildsEnabledEffect)) {
    yield* fromPromise(() => configureGlobalCompileJobserver(localEnvPath === undefined ? {} : { localEnvPath }));
  }
  yield* fromPromise(() => reconcileSyncStartup());
  yield* fromSync(() => serveServer());
});

if (import.meta.main) await runPromise(main);
