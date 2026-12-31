import { join } from "node:path"
import { Effect } from "effect"
import { SandboxError } from "./sandbox"

// Private image gc-worker-live2-15ffa7ee-5ab7e7b4 contains this shallow commit.
export const base = "15ffa7ee5fa9a29f19189bc630e52a0c7d056ae4"

// Supplied by the local builder, never by a model. Only changed files and the
// fixed receiver command cross this boundary. No checkout paths are uploaded.
export type VersionBundle = Effect.Effect<{ bytes: Uint8Array, install: string[] }, unknown>

export const version = Effect.fn("engine.gameVersion")(function* (game: string, bundle?: VersionBundle) {
  const revision = yield* Effect.tryPromise({
    try: async () => (await Bun.file(join(game, "build/gc-base/revision")).text()).trim(),
    catch: () => new SandboxError({ message: "Cannot read prepared game revision" })
  })
  if (revision === base) return { revision }
  if (!bundle || !/^[a-f0-9]{40}$/.test(revision))
    return yield* new SandboxError({ message: "The private image needs an update bundle for this game revision" })
  const update = yield* bundle.pipe(Effect.mapError(() => new SandboxError({ message: "Cannot build game update" })))
  return { revision, update }
})
