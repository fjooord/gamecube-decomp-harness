import { statSync } from "node:fs"
import { Journal } from "../store"
import { system, writeUp } from "../prompt"
import { localFontResponse } from "../../server/src/infrastructure/http/local-fonts"
import { Effect } from "effect"
import { readBuilds } from "../measure/history"
import { Reader } from "./reader"

// A fresh backup can replace the file under a running viewer. Reopen it and
// invalidate both browser cursors, even if the new recording reuses job IDs.
export function viewerJournal(path: string, snapshot: boolean) {
  let current: { dev: bigint; ino: bigint; journal: Journal; reader: Reader } | undefined
  function close() {
    current?.journal.db.close()
    current = undefined
  }
  function open() {
    const { dev, ino } = statSync(path, { bigint: true })
    if (current && current.dev === dev && current.ino === ino) return current
    close()
    const journal = new Journal(path, true)
    try {
      current = { dev, ino, journal, reader: new Reader(journal.db, snapshot) }
      return current
    } catch (error) {
      journal.db.close()
      throw error
    }
  }
  return { open, close }
}

export const serveViewer = (path: string, port: number, hostname = "127.0.0.1", snapshot = false) =>
  Effect.gen(function* () {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* Effect.fail(new Error("Invalid port"))
    const dir = import.meta.dir + "/../../frontend/dist"
    if (!(yield* Effect.promise(() => Bun.file(dir + "/index.html").exists())))
      return yield* Effect.fail(new Error("Build the dashboard first with bun run ui:build"))
    const html = (yield* Effect.tryPromise(() => Bun.file(dir + "/index.html").text()))
      .replace("<head>", '<head><meta name="engine-journal" content="true">')
    const source = yield* Effect.acquireRelease(
      Effect.sync(() => viewerJournal(path, snapshot)), source => Effect.sync(source.close))
    yield* Effect.try(() => source.open().reader.read())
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
              const { reader, journal } = source.open()
              const after = q.get("instance") === reader.instance ? Number(q.get("after")) : 0
              const data = reader.read(
                Number.isSafeInteger(after) ? after : 0,
                q.get("job") ?? "",
                q.get("range") ?? "all",
                Number(q.get("midnight"))
              )
              const cursor = q.get("instance") === data.instance ? Number(q.get("build")) : 0
              const history = data.replay ? { state: "missing", builds: [] }
                : readBuilds(journal.db, Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0)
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
