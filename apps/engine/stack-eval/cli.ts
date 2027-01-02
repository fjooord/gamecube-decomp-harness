#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { version } from "../agent"
import { listen } from "../mcp"
import { binaryBase, binaryPrompt } from "./binary"
import { rubricPrompt } from "./quality"
import { cases, file, loadArchive, prepare, ReplayError, sha } from "./inputs"
import { panel } from "./matrix"
import { replay } from "./replay"

function writer(dir: string) {
  mkdirSync(dir, { mode: 0o700 })
  return (name: string, value: unknown) => {
    const temp = resolve(dir, "." + crypto.randomUUID())
    const fd = openSync(temp, "wx", 0o600)
    try {
      writeFileSync(fd, JSON.stringify(value) + "\n")
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temp, resolve(dir, name + ".json"))
    const parent = openSync(dir, "r")
    try { fsyncSync(parent) } finally { closeSync(parent) }
  }
}

function options() {
  const string = { type: "string" } as const
  const { values: v } = parseArgs({ args: Bun.argv.slice(2), options: {
    cases: string, db: string, archive: string, image: string, game: string, objects: string,
    out: string, id: string, split: string, all: { type: "boolean" }, run: { type: "boolean" },
    repeat: string, parallel: string, rubric: string, panel: string
  } })
  if (!v.out || !v.image || !v.game || !v.objects || !!v.db === !!v.archive ||
      [v.id, v.split, v.all].filter(x => x !== undefined).length !== 1)
    throw new Error("Use --out NEW --image IMAGE --game ORIGINAL --objects GIT_DIR (--db DB | --archive JSON) (--id ID | --split tune|held | --all) [--cases FILE] [--repeat N] [--parallel N] [--rubric evidence|quality|binary-base|binary] [--panel low|medium|xhigh|sol-low|sol-high] [--run]")
  const repeat = Number(v.repeat ?? 1), parallel = Number(v.parallel ?? 1)
  if (![repeat, parallel].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Expected positive counts")
  const rubric = v.rubric ?? "evidence"
  const binary = rubric === "binary-base" || rubric === "binary"
  const prompt = rubric === "binary-base" ? binaryBase : rubric === "binary" ? binaryPrompt : rubricPrompt(rubric)
  if (v.panel !== undefined && rubric !== "quality") throw new Error("--panel requires --rubric quality")
  const models = binary ? [{ model: "claude-opus-5-6", effort: "low" }] as const : panel(v.panel)
  const raw = readFileSync(v.cases ?? resolve(import.meta.dir, "cases.json"), "utf8")
  const entries = Schema.decodeUnknownSync(Schema.fromJsonString(cases))(raw)
  if (new Set(entries.map(c => String(c.id))).size !== entries.length) throw new Error("Duplicate case id")
  const splits = new Map<string, string>()
  for (const c of entries) {
    for (const key of [c.unit, c.job]) {
      if (splits.has(key) && splits.get(key) !== c.split) throw new Error("Shared unit or job across splits: " + key)
      splits.set(key, c.split)
    }
  }
  const selected = entries.filter(c => v.all || c.split === v.split || String(c.id) === v.id)
  if (!selected.length) throw new Error("Empty selection")
  if (binary && selected.some(c => c.label !== 2 || c.quality))
    throw new Error("Binary replay needs checked rewrite IDs with targets stored separately")
  if (rubric === "quality" && selected.some(c => c.label !== 2 || !c.quality))
    throw new Error("Quality replay requires checked rewrite cases with a separate quality decision")
  if (new Set(selected.map(c => c.job)).size !== selected.length) throw new Error("Select one case per checked job")
  const image = execFileSync("podman", ["image", "inspect", "--format", "{{.Id}}", v.image], { encoding: "utf8" }).trim()
  if (!/^[a-f0-9]{64}$/.test(image)) throw new Error("Missing local image")
  return { rubric, prompt, models, out: resolve(v.out), game: resolve(v.game), objects: resolve(v.objects), db: v.db, archive: v.archive,
    repeat, parallel, image, selected, run: v.run ?? false, casesHash: sha(raw) }
}

const sources = [
  "../agent.ts", "../review.ts", "../review-cli.ts", "../pair.ts", "../frame-parts.ts", "../tools.ts",
  "../inspection.ts", "../mcp.ts", "../facts.ts", "../model.ts", "../gateway.ts", "../sandbox.ts",
  "../measure/build.py", "../measure/origin.ts", "prepare.py", "archive.py", "cli.ts", "inputs.ts", "replay.ts", "quality.ts", "matrix.ts", "binary.ts"
]
const message = (cause: Cause.Cause<unknown>) => {
  const failure = Cause.squash(cause)
  const error = Cause.isUnknownError(failure) ? failure.cause : failure
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000)
}

const runSuite = (opts: ReturnType<typeof options>, save: ReturnType<typeof writer>) => Effect.gen(function* () {
  const { game, objects, image, selected, repeat, parallel, run, out, casesHash, models } = opts
  const mode = run ? "inference" : "preflight"
  save("manifest", { mode, rubric: opts.rubric, started: new Date(), models, repeat, parallel, image, casesHash, selected,
    bun: Bun.version, promptHash: sha(opts.prompt), sources: Object.fromEntries(sources.map(s => [s, sha(file(s))])) })
  save("prompt", opts.prompt)
  const raw = yield* Effect.try(() => opts.archive ? readFileSync(opts.archive, "utf8") :
    execFileSync("python3", ["-IS", resolve(import.meta.dir, "archive.py"), resolve(opts.db!)], {
      encoding: "utf8", input: JSON.stringify(selected.map(c => c.job)), maxBuffer: 128 * 1024 * 1024
    }))
  const archive = yield* Effect.try(() => {
    save("archive", JSON.parse(raw))
    return loadArchive(raw)
  })
  const versions = yield* Effect.tryPromise(() => Promise.all(models.map(m => version(m.model))))
  save("runtime", { versions, archiveHash: sha(readFileSync(resolve(out, "archive.json"))) })
  const host = run ? yield* Effect.acquireRelease(Effect.sync(listen), h => Effect.promise(() => h.close())) : undefined
  console.log(mode, selected.length, "cases x", repeat, "repeats", out)
  const groups = yield* Effect.forEach(selected, (c, index) => Effect.gen(function* () {
    const dir = resolve(out, "case-" + (index + 1))
    const local = writer(dir)
    const results = []
    const ready = yield* Effect.result(Effect.gen(function* () {
      const { row, parentReport } = yield* Effect.try(() => archive.get(c))
      const { dir: copy, result } = yield* prepare(row, parentReport, game, objects, image)
      local("identity", { id: c.id, job: c.job, events: row.events, parent: row.check.commit, parentReport,
        patchHash: row.patchHash, factsRevision: row.report.revision, factsHash: sha(JSON.stringify(row.report)), ...result })
      return { row, copy, result }
    }).pipe(Effect.sandbox))
    for (let n = 1; n <= repeat; n++) {
      const store = writer(resolve(dir, "repeat-" + n))
      const start = Date.now()
      const key = { id: c.id, job: c.job, repeat: n, mode, start }
      store("started", key)
      const outcome = ready._tag === "Failure" ? ready : yield* Effect.result(
        replay(archive, ready.success.row, ready.success.copy, ready.success.result, image, store, host, opts.prompt, models)
          .pipe(Effect.scoped, Effect.timeout("30 minutes"), Effect.sandbox))
      const result = { ...key, ms: Date.now() - start, ...(outcome._tag === "Failure"
        ? { status: "error", error: message(outcome.failure) } : outcome.success) }
      store("result", result)
      console.log(JSON.stringify(result))
      results.push(result)
    }
    return results
  }).pipe(Effect.scoped), { concurrency: parallel })
  const results = groups.flat()
  save("results", results)
  const failed = results.filter(r => r.status === "error").length
  if (failed) return yield* new ReplayError({ message: failed + " failed attempts. See results.json" })
})

Effect.gen(function* () {
  const opts = yield* Effect.try(options)
  const save = yield* Effect.try(() => writer(opts.out))
  yield* runSuite(opts, save).pipe(Effect.tapCause(cause =>
    Effect.sync(() => save("failure", { at: Date.now(), error: message(cause) }))))
}).pipe(Effect.scoped, BunRuntime.runMain)
