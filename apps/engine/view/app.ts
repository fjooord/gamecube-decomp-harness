import { Component, Query, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Layer, Schema } from "effect"
import { outcome, type Item, type Snapshot } from "./reader"

const params = new URLSearchParams(location.search)
const job = params.get("job") ?? ""
const range = params.get("range") ?? "all"
const progress = params.has("range")
const home = progress ? "?range=" + encodeURIComponent(range) : "/"
const link = (r: Item) => (progress ? home + "&" : "?") + "job=" + encodeURIComponent(r.id)
const snapshot = Schema.declare(
  (s): s is Snapshot => !!s && typeof s === "object" && "rows" in s && Array.isArray(s.rows)
)

class Feed extends Query.Service<Feed>()("engine/Feed", {
  success: snapshot,
  error: Schema.String,
  staleTime: "0 seconds",
  refetchInterval: "3 seconds"
}) {
  static layer = this.toLayer(
    Effect.sync(() => {
      let prev: Snapshot | undefined
      return () =>
        Effect.tryPromise({
          try: async (signal) => {
            const midnight = new Date(prev?.replay || prev?.snapshot ? prev.now : Date.now()).setHours(0, 0, 0, 0)
            const q = new URLSearchParams({
              job,
              range,
              midnight: String(midnight),
              instance: prev?.instance ?? "",
              after: String(prev?.cursor ?? 0)
            })
            const response = await fetch("/api?" + q, { signal })
            if (!response.ok) throw new Error()
            let next = Schema.decodeUnknownSync(snapshot)(await response.json())
            if (
              range === "today" &&
              (next.replay || next.snapshot) &&
              new Date(next.now).setHours(0, 0, 0, 0) !== midnight
            ) {
              q.set("midnight", String(new Date(next.now).setHours(0, 0, 0, 0)))
              next = Schema.decodeUnknownSync(snapshot)(await (await fetch("/api?" + q, { signal })).json())
            }
            if (prev?.instance === next.instance) {
              const rows = new Map(prev.rows.map((r) => [r.id, r]))
              for (const row of next.rows) rows.set(row.id, row)
              next.rows = [...rows.values()]
              next.events = prev.events.concat(next.events)
              if (next.result === undefined) next.result = prev.result
            }
            prev = next
            return next
          },
          catch: () => "Connection lost. Retrying…"
        })
    })
  )
}

const pct = (v: number | null) => (v == null ? "Unknown" : v === 100 ? "100%" : Math.min(99.99, +v.toFixed(2)) + "%")
const elapsed = (ms: number) => Math.floor(ms / 60000) + "m " + Math.floor((ms / 1000) % 60) + "s"
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
const date = (ms: number) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" }) + " · " + time(ms)
const score = (r: Item) => pct(r.initial) + " → " + (r.best == null ? "–" : pct(r.best))
const saved = (r: Item) => (r.final == null ? "No saved gain" : "Saved " + pct(r.final))
const color: Record<string, string> = {
  Unreviewed: "info",
  Natural: "success",
  Better: "decision",
  Clue: "warning",
  "Needs review": "neutral",
  Failed: "danger",
  Nothing: "muted"
}
const Message = UiSchema.TaggedEnum({ Searched: { text: Schema.String }, Filtered: { filter: Schema.String } })
const Viewer = Html.component({
  name: "Viewer",
  model: Schema.Struct({ text: Schema.String, filter: Schema.String }),
  message: Message,
  queries: { feed: { query: Feed, args: () => ({}) } }
})
  .make({
    init: () => ({ text: "", filter: "" }),
    update: {
      Searched: ($, { text }) => $.evolve({ text }),
      Filtered: ($, { filter }) => $.evolve({ filter })
    },
    view: (h, model) => {
      const feed = h.queries.feed
      if (feed._tag !== "Success")
        return h.main.children(feed._tag === "Initial" ? "Reading journal…" : "Connection lost. Retrying…")
      const s = feed.value
      const active = s.rows.filter((r) => !r.ended)
      const left = s.waiting == null ? "Queue unknown" : s.waiting + active.length + " left"
      const quiet = (r: Item) => s.now - r.last >= 180000
      const title = (r: Item) =>
        h.div
          .class("name")
          .attr("title", r.symbol + " · " + r.source)
          .children(h.strong.children(r.symbol), h.small.children(r.source))
      const search = h.input
        .attr("type", "search")
        .attr("placeholder", "Find function or file")
        .attr("aria-label", "Find function or file")
        .attr("value", model.text)
        .on("input", ({ value }) => Message.Searched({ text: value }))
      const found = (r: Item) => (r.symbol + " " + r.source).toLowerCase().includes(model.text.trim().toLowerCase())
      const now = () => {
        const silent = active.filter(quiet).length
        const pool = new Map(active.map((r) => [r.place, r]))
        const places = Array.from({ length: s.places }, (_, i) => i + 1)
        const priority = (n: number) => {
          const r = pool.get(n)
          return !r ? 2 : quiet(r) ? 0 : 1
        }
        return h.section.children(
          h.div
            .class("head")
            .children(
              h.h1.children(
                active.length
                  ? active.length + (s.finished || s.snapshot ? " in progress" : " working")
                  : "No active workers"
              ),
              h.span.children(left),
              silent ? h.b.class("danger").children(silent + " quiet") : null,
              search
            ),
          s.inferred ? h.p.children("Places estimated from overlapping jobs.") : null,
          !active.length ? h.a.class("next").attr("href", "?range=all").children("See finished functions →") : null,
          h.div
            .class("row labels")
            .children(
              "Place",
              h.span.children("Function / file"),
              h.span.children("Step"),
              h.span.children("Time"),
              h.span.children("Start → best test"),
              h.span.children("Tests"),
              h.span.children("Current idea")
            ),
          ...places
            .sort((a, b) => priority(a) - priority(b))
            .map((n) => {
              const r = pool.get(n)
              if (!r)
                return model.text
                  ? null
                  : h.div
                      .key("idle" + n)
                      .class("row idle")
                      .children(String(n), h.span.children("Idle"))
              if (!found(r)) return null
              return h.a
                .key(r.id)
                .class("row" + (quiet(r) ? " quiet" : ""))
                .attr("href", link(r))
                .children(
                  h.code.children(String(n)),
                  title(r),
                  h.b
                    .class(quiet(r) ? "danger" : "info")
                    .children(r.step, quiet(r) ? h.small.children("Quiet " + elapsed(s.now - r.last)) : null),
                  h.span.children(elapsed(s.now - r.started)),
                  h.span.children(score(r), r.final != null ? h.small.children(saved(r)) : null),
                  h.span.children(String(r.tests)),
                  h.div
                    .class("idea")
                    .attr("title", r.idea)
                    .children(r.idea || "Reading the function")
                )
            })
        )
      }

      const history = () => {
        const done = s.rows.filter((r) => r.ended != null && r.ended >= s.since).sort((a, b) => b.ended! - a.ended!)
        const end = !active.length && range === "all" && done.length ? done[0].ended! : s.now
        const duration = Math.max(1, end - Math.max(s.since, s.first))
        const groups = Object.keys(color)
          .filter(
            (k) =>
              ["Failed", "Nothing", "Better"].includes(k) ||
              (k === "Unreviewed" && !s.gate) ||
              (s.gate && ["Clue", "Natural"].includes(k)) ||
              done.some((r) => outcome(r) === k)
          )
          .map((k) => ({ k, rows: done.filter((r) => outcome(r) === k) }))
        const max = Math.max(1, ...groups.map((g) => g.rows.length))
        const failures = done.filter((r) => outcome(r) === "Failed")
        const filtered = done.filter((r) => found(r) && (!model.filter || outcome(r) === model.filter))
        const rate = ((done.length * 3600000) / duration).toFixed(1)
        const choose = (k: string, count: number) =>
          h.button
            .key(k || "all")
            .class((color[k] ?? "") + (model.filter === k ? " selected" : ""))
            .on("click", () => Message.Filtered({ filter: k === model.filter ? "" : k }))
            .children((k || "All") + " " + count)
        return h.section.children(
          // Whole-game progress belongs here once combined build measurements exist.
          h.div.class("head").children(
            h.h1.children(done.length + " jobs finished"),
            h.span.children(new Set(done.map((r) => JSON.stringify([r.unit, r.symbol]))).size + " targets"),
            h.span.children(left),
            h.span.children(rate + " / hour"),
            h.nav.children(
              ...[
                ["hour", "Last hour"],
                ["today", "Today"],
                ["day", "24 hours"],
                ["all", "All"]
              ].map(([k, label]) =>
                h.a
                  .key(k)
                  .attr("href", "?range=" + k)
                  .class(range === k ? "selected" : "")
                  .children(label)
              )
            )
          ),
          s.gate
            ? h.p.children(
                done.filter((r) => r.exact).length +
                  " reached 100% at check · " +
                  done.filter((r) => outcome(r) === "Natural").length +
                  " passed review"
              )
            : null,
          h.div.class("chart").children(
            h.small.children(String(max)),
            h.svg
              .attr("viewBox", "0 0 1000 160")
              .attr("preserveAspectRatio", "none")
              .attr("aria-label", "Cumulative finished jobs by result")
              .children(
                ...groups
                  .filter((g) => g.rows.length)
                  .map(({ k, rows }) => {
                    const path = rows
                      .slice()
                      .reverse()
                      .map((r, i) => {
                        const x = (1000 * (r.ended! - s.since)) / Math.max(1, end - s.since)
                        return x + "," + (159 - (157 * i) / max) + " " + x + "," + (159 - (157 * (i + 1)) / max)
                      })
                    return h.polyline
                      .key(k)
                      .class(color[k])
                      .attr("fill", "none")
                      .attr("stroke", "currentColor")
                      .attr("vector-effect", "non-scaling-stroke")
                      .attr("points", "0,159 " + path.join(" ") + " 1000," + (159 - (157 * rows.length) / max))
                  })
              ),
            h.div.class("axis").children(date(s.since), h.span.children(date(end)))
          ),
          h.div.class("filters").children(choose("", done.length), ...groups.map((g) => choose(g.k, g.rows.length))),
          h.p.children(
            "Tokens   ·   " +
              s.tokens.input.toLocaleString() +
              " new   /   " +
              s.tokens.cached.toLocaleString() +
              " cached   /   " +
              s.tokens.output.toLocaleString() +
              " output"
          ),
          failures.length
            ? h.details.children(
                h.summary.class("danger").children(failures.length + " failed · " + failures[0].reason),
                ...failures.map((r) =>
                  h.a
                    .key(r.id)
                    .class("next")
                    .attr("href", link(r))
                    .children(r.symbol + " · " + r.reason)
                )
              )
            : null,
          h.div.class("head").children(h.h2.children("Finished functions"), search),
          ...filtered.map((r) =>
            h.a
              .key(r.id)
              .class("finished")
              .attr("href", link(r))
              .children(
                h.span.children(date(r.ended!)),
                h.div
                  .class("name")
                  .children(
                    title(r),
                    ["failed", "interrupted", "timeout", "context", "rejected"].includes(r.status) ||
                      (r.reason !== "passed" && r.reason !== "nothing")
                      ? h.small.attr("title", r.reason).children(r.reason)
                      : null
                  ),
                h.b.class(color[outcome(r)]).children(outcome(r)),
                h.span.children(saved(r), h.small.children("Best test " + (r.best == null ? "–" : pct(r.best)))),
                h.span.children(r.tests + " tests")
              )
          ),
          filtered.length ? null : h.p.children("No functions in this selection.")
        )
      }

      const detail = () => {
        const r = s.rows[0]
        if (!r) return h.p.children("Job unavailable.")
        const calls = new Map<string, string>()
        const variants = new Map<string, string>()
        const messages = s.events.filter((e) => e.kind === "message" || e.kind === "system")
        const fold = (label: string, text: string) =>
          h.details.children(h.summary.children(label), h.pre.children(text))
        let previous = ""
        const scores = s.events
          .filter((e) => e.kind === "test")
          .map((e) => ({ at: e.at, score: JSON.parse(e.data).score as number | null }))
          .filter((t): t is { at: number; score: number } => t.score != null)
        if (r.initial != null) scores.unshift({ at: r.started, score: r.initial })
        const low = Math.floor(Math.min(...scores.map((t) => t.score)))
        const high = Math.ceil(Math.max(...scores.map((t) => t.score)))
        const timeline = s.events.map((e) => {
          if (e.kind === "message" || e.kind === "system") return null
          const d = JSON.parse(e.data)
          const event = (label: string, text = "", extra = "") =>
            h.article
              .key(String(e.seq))
              .children(
                h.code.children(elapsed(e.at - r.started)),
                h.div.children(
                  h.strong.children(label),
                  text ? h.div.children(text) : null,
                  extra ? fold("Details", extra) : null
                )
              )
          switch (e.kind) {
            case "call":
              if (d.toolName === "keep_variant") calls.set(d.toolCallId, d.args.test_id)
              if (d.toolName === "test_variants") {
                previous = d.args.idea
                return event(previous, "Expected · " + d.args.expect)
              }
              if (d.toolName === "finish") return event("Final check", d.args.reason)
              return null
            case "test": {
              variants.set(d.id, d.variant)
              const heading = previous === d.idea ? "" : d.idea + " · " + d.expect + " · "
              previous = d.idea
              return event(
                heading + d.variant + "   " + (d.score == null ? "Failed" : pct(d.score)),
                d.error || (d.inside ? "Inside · " + d.inside : "")
              )
            }
            case "answer":
              if (d.name === "keep_variant") {
                const id = calls.get(d.id) ?? ""
                return event(
                  /"kept"\s*:\s*true/.test(d.text) ? "Kept " + (variants.get(id) ?? id) : "Keep refused",
                  "",
                  d.text
                )
              }
              if (["draft", "why", "inside"].includes(d.name) || /\binside\b/.test(d.name)) {
                let text = d.text
                try {
                  const result = JSON.parse(text)
                  const summary =
                    d.name === "draft" && result.changes
                      ? result.changes.length +
                        (result.more_changes ?? 0) +
                        " differences · " +
                        (result.names_only ?? 0) +
                        " name changes"
                      : [result.first, result.edit].filter(Boolean).join(" ")
                  if (summary) return event(d.name, summary, JSON.stringify(result, null, 2))
                } catch {
                  /* plain output */
                }
                return event(d.name, text.slice(0, 160), text)
              }
              return d.error ? event(d.name + " failed", d.text) : null
            case "retry":
            case "review-retry":
              return event(
                e.kind === "retry" ? "Model retry" : "Review retry",
                "Attempt " + d.attempt + " · " + d.ms + " ms"
              )
            case "check":
              return event(
                "Check " + d.status + " · " + pct(d.score_before) + " → " + pct(d.score_after),
                d.reasons.join(" "),
                d.patch
              )
            case "review":
              return event("Review · " + d.verdict, d.why + " " + d.lines.join(" "), d.patch)
            case "saved":
              return d.id.startsWith("lesson-")
                ? event("Lesson", d.data.observation + " " + d.data.reusable_when)
                : null
            case "write-up":
              return event("Write-up", d)
            case "error":
              return event("Failed", String(d).split("\n")[0])
            case "closed":
              return event("Finished · " + outcome(r), r.reason)
            default:
              return null
          }
        })
        return h.section.class("detail").children(
          h.a.attr("href", home).children("← " + (progress ? "Progress" : "Now")),
          h.h1.children(r.symbol),
          h.p.children(r.source + " · " + date(r.started) + " · " + (r.ended ? outcome(r) : r.step)),
          h.p.children(
            "Start " +
              pct(r.initial) +
              " · Best test " +
              (r.best == null ? "–" : pct(r.best)) +
              " · " +
              saved(r) +
              " · " +
              r.tests +
              " tests"
          ),
          r.ended && r.reason !== "passed" ? h.p.children(r.reason) : null,
          ...s.tries.map((other) =>
            h.a
              .key(other.id)
              .class("next")
              .attr("href", link(other))
              .children("Other try · " + date(other.started) + " · " + (other.ended ? outcome(other) : other.step))
          ),
          scores.length > 1
            ? h.div.class("chart").children(
                h.small.children("Test scores · " + low + "–" + high + "%"),
                h.svg
                  .attr("viewBox", "0 0 1000 160")
                  .attr("preserveAspectRatio", "none")
                  .children(
                    h.polyline
                      .class("info")
                      .attr("fill", "none")
                      .attr("stroke", "currentColor")
                      .attr("vector-effect", "non-scaling-stroke")
                      .attr(
                        "points",
                        scores
                          .map(
                            (t) =>
                              (1000 * (t.at - r.started)) / Math.max(1, (r.ended ?? s.now) - r.started) +
                              "," +
                              (158 - (156 * (t.score - low)) / Math.max(1, high - low))
                          )
                          .join(" ")
                      )
                  ),
                h.div.class("axis").children(date(r.started), h.span.children(date(r.ended ?? s.now)))
              )
            : null,
          s.result?.check?.patch ? fold("Final diff", s.result.check.patch) : null,
          h.details.children(
            h.summary.children("Full messages (" + messages.length + ")"),
            ...messages.map((m) => h.pre.key(String(m.seq)).children(JSON.stringify(JSON.parse(m.data), null, 2)))
          ),
          h.h2.children("Timeline"),
          ...timeline
        )
      }

      return h.main.children(
        h.header.children(
          h.strong.children("GameCube"),
          h.nav.children(
            h.a
              .class(progress ? "" : "selected")
              .attr("href", "/")
              .children("Now"),
            h.a
              .class(progress ? "selected" : "")
              .attr("href", "?range=all")
              .children("Progress")
          ),
          h.small.children(
            (s.finished ? "Replay ended" : s.replay ? "Replay" : s.snapshot ? "Snapshot" : "Connected") +
              " · " +
              date(s.now)
          )
        ),
        job ? detail() : progress ? history() : now()
      )
    }
  })
  .pipe(Component.provide(Feed.layer))

Layer.launch(BrowserHost.mount(Viewer, {}, document.getElementById("root")!)).pipe(Effect.runFork)
