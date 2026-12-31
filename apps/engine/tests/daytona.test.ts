import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { daytonaRun, type DaytonaV2 } from "../daytona"
import { base } from "../game-version"

type Options = Parameters<DaytonaV2["create"]>[1]
type Box = Awaited<ReturnType<DaytonaV2["create"]>>

function fake() {
  const active = new Set<Box>()
  const requests: Options[] = []
  const calls: string[][] = []
  const make = (run: string, owner = "gc-engine-worker", labels = { run, owner }) => {
    const box: Box = {
      id: crypto.randomUUID(), labels, state: "started",
      fs: { async writeBytes() {} },
      async delete() { active.delete(box) },
      async start() {}, async refreshData() {},
      async exec({ argv }) {
        calls.push(argv)
        return { stdout: "answer", stderr: "", ...(argv.at(-1) !== "missing" && { exitCode: 0 }) }
      }
    }
    active.add(box)
    return box
  }
  const client: DaytonaV2 = {
    async create(_, options) {
      requests.push(options)
      const { run, owner } = options.labels
      return make(run, owner, { ...options.labels, run, owner })
    },
    async list({ cursor }) {
      return cursor ? { items: Array.from(active) } : { nextCursor: "next", items: [] }
    }
  }
  return { active, calls, client, make, requests }
}

async function checkout<T>(run: (path: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "worker-test-"))
  try {
    await mkdir(join(dir, "build/gc-base"), { recursive: true })
    await writeFile(join(dir, "build/gc-base/revision"), base)
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true })
  }
}

test("opening and closing a run cleans just its own labels, including later pages", () => checkout(game => {
  const { make, client, active, requests, calls } = fake()
  const untouched = [make("other"), make("run", "other")]
  make("run")
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const open = yield* daytonaRun(client, "run")
    expect([...active]).toEqual(untouched)
    yield* Effect.scoped(Effect.gen(function* () {
      const box = yield* open(game, () => {})
      expect(active.size).toBe(3)
      expect(requests[0]).toMatchObject({
        labels: { run: "run", owner: "gc-engine-worker" },
        resources: { cpuMax: 0.5, memoryMax: 0.5, diskMax: 0.5 },
        persistent: true, networkPolicy: { blockAll: true },
        lifecyclePolicy: { timeoutSeconds: 2400, onTimeout: "delete", idleExpirySeconds: 60, onIdleTimeout: "stop" }
      })
      expect(yield* box.exec(["printf", "$(false)"], "", 2)).toBe("answer")
      expect(calls.at(-1)?.slice(-5)).toEqual(["timeout", "--kill-after=2", "2", "printf", "$(false)"])
      expect((yield* Effect.exit(box.exec(["missing"])))._tag).toBe("Failure")
    }))
    expect([...active]).toEqual(untouched)
    make("run")
  }))).then(() => { expect([...active]).toEqual(untouched) })
}))

test("a lost response retries the same ticket and keeps the job open", () => checkout(game => {
  const { client, requests, active } = fake()
  const create = client.create
  let first: Options | undefined
  client.create = async (img, options) => {
    if (!first) { first = options; throw { statusCode: 429 } }
    return create(img, options)
  }
  const waits: string[] = []
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const open = yield* daytonaRun(client, "busy")
    yield* open(game, event => waits.push(event.reason))
    expect(waits).toEqual(["HTTP 429"])
    expect(requests[0]).toEqual(first!)
  }))).then(() => { expect(active.size).toBe(0) })
}))

test("job 101 waits for a deletion, then uses the released slot", () => checkout(game => {
  const { client, requests, active } = fake()
  let peak = 0
  let waits = 0
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const open = yield* daytonaRun(client, "pool")
    yield* Effect.forEach(Array.from({ length: 101 }), () => Effect.scoped(Effect.gen(function* () {
      yield* open(game, () => { waits++ })
      peak = Math.max(peak, active.size)
      yield* Effect.sleep(30)
    })), { concurrency: "unbounded" })
    expect(peak).toBe(100)
    expect(waits).toBe(1)
    expect(new Set(requests.map(r => r.idempotencyKey)).size).toBe(100)
    expect(active.size).toBe(0)
  })))
}))

test("a pinned checkout installs the builder bundle before protecting the base", () => checkout(async game => {
  const { client, active, calls } = fake()
  const revision = "a".repeat(40)
  await writeFile(join(game, "build/gc-base/revision"), revision)
  const create = client.create
  const files: string[] = []
  client.create = async (image, options) => {
    const box = await create(image, options)
    box.fs.writeBytes = async (file, bytes) => { files.push(file, Buffer.from(bytes).toString()) }
    const exec = box.exec
    box.exec = async (cmd, config) => ({ ...await exec(cmd, config), stdout: revision })
    return box
  }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const open = yield* daytonaRun(client, "pinned")
    yield* open(game, () => {}, Effect.succeed({ bytes: Buffer.from("changes"), install: ["receiver"] }))
    expect(files).toEqual(["/tmp/game-update", "changes"])
    expect(calls.at(-2)?.at(-1)).toBe("receiver")
    expect(calls.at(-1)?.at(-1)).toBe(revision)
    expect(calls.at(-1)?.[2]).toContain("remount,bind,ro")
  })))
  expect(active.size).toBe(0)
}))
