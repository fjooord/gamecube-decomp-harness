import type { Journal } from "../store"
import { system, writeUp } from "../prompt"
import { localFontResponse } from "../../server/src/infrastructure/http/local-fonts"
import { Effect } from "effect"
import { readBuilds } from "../measure/history"
import { Reader } from "./reader"

export const serveViewer = (journal: Journal, port: number, hostname = "127.0.0.1", snapshot = false) =>
  Effect.gen(function* () {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* Effect.fail(new Error("Invalid port"))
    const db = journal.db
    const dir = import.meta.dir + "/../../frontend/dist"
    if (!(yield* Effect.promise(() => Bun.file(dir + "/index.html").exists())))
      return yield* Effect.fail(new Error("Build the dashboard first with bun run ui:build"))
    const html = (yield* Effect.tryPromise(() => Bun.file(dir + "/index.html").text()))
      .replace("<head>", '<head><meta name="engine-journal" content="true">')
    const reader = new Reader(db, snapshot)
    yield* Effect.try(() => reader.read())
    const server = yield* Effect.acquireRelease(
      Effect.try(() =>
        Bun.serve({
          hostname,
          port,
          fetch(request) {
            const url = new URL(request.url)
            const { pathname, searchParams: q } = url
            const font = localFontResponse(request, url)
            if (font) return font
            if (request.method !== "GET") return new Response(null, { status: 405 })
            if (pathname === "/api") {
              const after = q.get("instance") === reader.instance ? Number(q.get("after")) : 0
              const data = reader.read(
                Number.isSafeInteger(after) ? after : 0,
                q.get("job") ?? "",
                q.get("range") ?? "all",
                Number(q.get("midnight"))
              )
              const cursor = q.get("instance") === data.instance ? Number(q.get("build")) : 0
              const history = data.replay ? { state: "missing", builds: [] }
                : readBuilds(db, Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0)
              const extra = q.get("section") === "agents" ? { prompts: [system, writeUp("<outcome>")] }
                : q.get("section") === "knowledge" && !data.replay ? { library: journal.library(q.get("search") ?? "") }
                : {}
              return Response.json({ ...data, ...history, ...extra }, { headers: { "cache-control": "no-store" } })
            }
            // Preserve the browser origin when a private review proxy terminates TLS.
            if (pathname === "/") return new Response(null, { status: 302, headers: { location: "/harness/run" + url.search } })
            if (/^\/assets\/[\w.-]+\.(js|css|woff2|svg|png)$/.test(pathname))
              return new Response(Bun.file(dir + pathname))
            if (/^\/(overview|harness|agents|trace|reviews|knowledge|style)(\/.*)?$/.test(pathname))
              return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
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
