import type { Database } from "bun:sqlite"
import { Effect } from "effect"
import { Reader } from "./reader"

export const serveViewer = (db: Database, port: number, hostname = "127.0.0.1", snapshot = false) =>
  Effect.gen(function* () {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* Effect.fail(new Error("Invalid port"))
    const dir = import.meta.dir + "/dist"
    if (!(yield* Effect.promise(() => Bun.file(dir + "/index.html").exists())))
      return yield* Effect.fail(new Error("Build the viewer first with bun run --cwd apps/engine view:build"))
    const reader = new Reader(db, snapshot)
    yield* Effect.try(() => reader.read())
    const server = yield* Effect.acquireRelease(
      Effect.try(() =>
        Bun.serve({
          hostname,
          port,
          fetch(request) {
            const { pathname, searchParams: q } = new URL(request.url)
            if (request.method !== "GET") return new Response(null, { status: 405 })
            if (pathname === "/api") {
              const after = q.get("instance") === reader.instance ? Number(q.get("after")) : 0
              const data = reader.read(
                Number.isSafeInteger(after) ? after : 0,
                q.get("job") ?? "",
                q.get("range") ?? "all",
                Number(q.get("midnight"))
              )
              return Response.json(data, { headers: { "cache-control": "no-store" } })
            }
            if (pathname === "/" || /^\/[\w.-]+\.(js|css|woff2)$/.test(pathname))
              return new Response(Bun.file(dir + (pathname === "/" ? "/index.html" : pathname)))
            return new Response(null, { status: 404 })
          },
          error: () => new Response("Journal unavailable", { status: 503 })
        })
      ),
      (server) => Effect.promise(() => server.stop(true))
    )
    console.log(server.url.href)
    return yield* Effect.never
  }).pipe(Effect.scoped)
