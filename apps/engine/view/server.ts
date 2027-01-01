import { existsSync, statSync } from "node:fs"
import { Journal } from "../store"
import { precedentGuide, reviewPrompt } from "../review"
import { handOver, workerPrompt, writerPrompt, writeUp } from "../prompt"
import { localFontResponse } from "../../server/src/infrastructure/http/local-fonts"
import { Effect } from "effect"
import { anchor } from "../measure/history"
import { viewerHistory } from "./history"
import { codeGains, countGains } from "../repair"
import { Reader } from "./reader"

// An existing recording always shows the prompt actually sent to its workers.
export const agentPrompts = (recorded?: string, reviewer = reviewPrompt) =>
  [recorded ?? workerPrompt({ accessor: true, tries: true }), writeUp("<outcome>") +
    "\n\nWhen ENGINE_WRITE_UP_MODEL names another model, it starts a new session\n" + writerPrompt + "\n\n" + handOver("<outcome>", "<record>"),
    reviewer + "\n\nWhen the input includes facts.edits.rows[].precedents\n" + precedentGuide]

// The judge can finish without writing a worker event. Check its flag on each poll.
export const judgePending = (file = process.env.ENGINE_JUDGE_PENDING_FILE) => !!file && existsSync(file)

// A fresh backup can replace the file under a running viewer. Reopen it and
// invalidate both browser cursors, even if the new recording reuses job IDs.
export function viewerJournal(path: string, snapshot: boolean) {
  let current: {
    dev: bigint; ino: bigint; ctimeNs: bigint; first: string | undefined; journal: Journal; reader: Reader
  } | undefined
  function close() {
    current?.journal.db.close()
    current = undefined
  }
  function open() {
    const { dev, ino, ctimeNs } = statSync(path, { bigint: true })
    const previous = current && current.dev === dev && current.ino === ino ? current : undefined
    if (previous && previous.ctimeNs === ctimeNs && previous.first === anchor(previous.journal.db) &&
        previous.reader.resume(previous.journal.db)) return previous
    // A copy can preserve both inode and SQLite change counter. A fresh
    // connection sees the new pages even if the old connection cached them.
    const journal = new Journal(path, true)
    try {
      const first = anchor(journal.db)
      const reader = previous && previous.first === first && previous.reader.resume(journal.db)
        ? previous.reader : new Reader(journal.db, snapshot)
      close()
      current = { dev, ino, ctimeNs, first, journal, reader }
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
              const history = viewerHistory(journal.db, Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0,
                data.replay ? data.now : undefined, data.correction?.through, data.correction?.generation)
              const extra = q.get("section") === "agents" ? { prompts: agentPrompts(reader.workerPrompt, reader.reviewerPrompt) }
                : q.get("section") === "knowledge" && !data.replay ? { library: journal.library(q.get("search") ?? "") }
                : {}
              const check = data.result?.check
              const repairGains = check?.repair === true && check.fresh === true && Array.isArray(check.better)
                ? countGains(codeGains(check.better, true)) : undefined
              return Response.json({ ...data, ...history, ...extra, repairGains, judgePending: judgePending() },
                { headers: { "cache-control": "no-store" } })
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
