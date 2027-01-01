import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, type Scope } from "effect"
import { daytonaRun, type DaytonaV2 } from "../daytona"
import type { Sandbox, SandboxError } from "../sandbox"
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
      process: {
        async list() { return { items: [] } },
        connect() { throw new Error("unexpected reconnect") },
        async killAll() { return [] }
      },
      async delete() { active.delete(box) },
      async updateLifecyclePolicy() {}, async start() {}, async refreshData() {},
      async exec({ argv }, { tag }) {
        calls.push(argv)
        return { stdout: "answer", stderr: tag ?? "", ...(argv.at(-1) !== "missing" && { exitCode: 0 }) }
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
        lifecyclePolicy: { timeoutSeconds: 2400, onTimeout: "delete", idleExpirySeconds: 1800, onIdleTimeout: "stop" }
      })
      expect(yield* box.exec(["printf", "$(false)"], "", 2)).toBe("answer")
      expect(calls.at(-1)?.slice(-5)).toEqual(["timeout", "--kill-after=2", "2", "printf", "$(false)"])
      const accessor = ["/opt/gc/accessor", "--member", "TPoint::mValue", "--with", "getValue"]
      yield* box.exec(accessor, "", 300)
      expect(calls.at(-1)?.[0]).toBe("unshare")
      expect(calls.at(-1)?.join(" ")).toContain("ACCESSOR_TWIN=1")
      expect(calls.at(-1)?.slice(-6)).toEqual(["300", ...accessor])
      expect((yield* Effect.exit(box.exec(["missing"])))._tag).toBe("Failure")
    }))
    expect([...active]).toEqual(untouched)
    make("run")
  }))).then(() => { expect([...active]).toEqual(untouched) })
}))

test("a paused worker keeps its Daytona box past the cleanup timeout", () => checkout(game => {
  const { client, active } = fake()
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const open = yield* daytonaRun(client, "paused", 1)
    const box = yield* open(game, () => {})
    const renewals: number[] = []
    const [owned] = active
    owned.updateLifecyclePolicy = async options => { renewals.push(options.timeoutSeconds) }
    yield* Effect.sleep(1150)
    expect(renewals).toContain(1)
    expect(yield* box.exec(["pwd"])).toBe("answer")
  })))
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

function scenario(run: (guest: Box, box: Sandbox) => Effect.Effect<void, SandboxError, Scope.Scope>) {
  return checkout(game => {
    const { client, active } = fake()
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const open = yield* daytonaRun(client, "cleanup")
      const box = yield* open(game, () => {})
      yield* run([...active][0], box)
    })))
  })
}

test("an interrupted command is fenced and reaped before the final check", () => scenario((guest, box) => Effect.gen(function* () {
  const started = Promise.withResolvers<void>()
  const cleaning = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const events: string[] = []
  let commandTag: string | undefined
  let child: ReturnType<typeof setTimeout>
  const exec = guest.exec
  guest.exec = async (command, options) => {
    const name = command.argv.at(-1)!
    events.push(name)
    if (name === "edit") {
      commandTag = options.tag
      child = setTimeout(() => events.push("late write"), 500)
      started.resolve()
      await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }))
      throw { statusCode: 499 }
    }
    return exec(command, options)
  }
  guest.fs.writeBytes = async file => { events.push(file) }
  let attempts = 0
  guest.process.killAll = async ({ tag }) => {
    if (++attempts === 1) throw { statusCode: 503 }
    cleaning.resolve()
    await release.promise
    if (tag === commandTag) clearTimeout(child)
    events.push("reaped")
    return []
  }
  const command = yield* Effect.forkChild(box.exec(["edit"]))
  yield* Effect.promise(() => started.promise)
  command.interruptUnsafe()
  yield* Effect.promise(() => cleaning.promise)
  const check = yield* Effect.forkChild(box.exec(["check"]))
  yield* Effect.yieldNow
  expect(command.pollUnsafe()).toBeUndefined()
  expect(events.at(-1)).toBe("/tmp/gc-exec-" + commandTag)
  release.resolve()
  expect(yield* Fiber.join(check)).toBe("answer")
  yield* Effect.sleep(510)
  expect(events.slice(-2)).toEqual(["reaped", "check"])
})))

test("normal exit uses the subreaper in one request", () => scenario((guest, box) => Effect.gen(function* () {
  let calls = 0
  const exec = guest.exec
  guest.exec = async (command, options) => {
    calls++
    return exec(command, options)
  }
  guest.process.killAll = async () => { throw { statusCode: 403 } }
  expect(yield* box.exec(["bash", "-c", "sleep 1 &"])).toBe("answer")
  expect(calls).toBe(1)
})))

test("an unconfirmed cleanup prevents the final check from starting", () => scenario((guest, box) => Effect.gen(function* () {
  let calls = 0
  guest.exec = async () => { calls++; return { stdout: "", stderr: "" } }
  guest.process.killAll = async () => { throw { statusCode: 403 } }
  expect((yield* Effect.exit(box.exec(["edit"])))._tag).toBe("Failure")
  expect((yield* Effect.exit(box.exec(["check"])))._tag).toBe("Failure")
  expect(calls).toBe(1)
})))

test("a failed fence still stops active writers and prevents reuse", () => scenario((guest, box) => Effect.gen(function* () {
  const events: string[] = []
  guest.exec = async ({ argv }) => { events.push(argv.at(-1)!); return { stdout: "", stderr: "" } }
  guest.fs.writeBytes = async () => { throw { statusCode: 403 } }
  guest.process.killAll = async () => { events.push("kill"); return [] }
  expect((yield* Effect.exit(box.exec(["edit"])))._tag).toBe("Failure")
  expect((yield* Effect.exit(box.exec(["check"])))._tag).toBe("Failure")
  expect(events).toEqual(["edit", "kill"])
})))

test("a refused start backs off before retrying the same tag", () => scenario((guest, box) => Effect.gen(function* () {
  const exec = guest.exec
  const tags: string[] = []
  guest.exec = async (cmd, options) => {
    tags.push(options.tag!)
    if (tags.length === 1) throw { statusCode: 429, retryAfterSeconds: 0.22 }
    return exec(cmd, options)
  }
  const before = Date.now()
  expect(yield* box.exec(["edit"])).toBe("answer")
  expect(Date.now() - before).toBeGreaterThanOrEqual(210)
  expect(tags).toEqual([tags[0], tags[0]])
})))

test("recover retained output after a dropped response without replaying edits", () => scenario((guest, box) => Effect.gen(function* () {
  let starts = 0, reads = 0, tag = ""
  guest.exec = async (_, options) => { starts++; tag = options.tag!; throw new Error("connection lost") }
  guest.process.list = async () => ({ items: [{ id: "previous" }] })
  guest.process.connect = () => ({
    async wait() { return { exitCode: 0 } },
    async logs({ cursor }) {
      if (++reads === 1) throw { statusCode: 502 }
      const items = cursor ? [{ channel: "stderr", data: tag }] : [{ channel: "stdout", data: "retained tail" }]
      return { items, eof: !!cursor, nextCursor: "page2", truncatedHead: true }
    }
  })
  expect(yield* box.exec(["edit"])).toBe("retained tail")
  expect(starts).toBe(1)
  expect(reads).toBe(3)
})))

test.skipIf(process.platform !== "linux")("a real detached child cannot write after a successful shell", () =>
  scenario((guest, box) => Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "worker-child-")))
    guest.exec = async ({ argv }, { tag }) => {
      // Run the guest supervisor without the VM's root-only setpriv flags.
      const process = Bun.spawn(argv.slice(argv.indexOf("python3")), { cwd: dir, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdout, stderr] = await Promise.all([
        process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()
      ])
      await rm("/tmp/gc-exec-" + tag, { force: true })
      return { exitCode, stdout, stderr }
    }
    yield* box.exec(["sh", "-c", `
      setsid sh -c 'touch started; sleep 0.2; touch late' </dev/null >/dev/null 2>&1 &
      until test -f started; do sleep 0.01; done
    `], "", 3).pipe(
      Effect.andThen(Effect.sleep(300)),
      Effect.andThen(Effect.promise(async () => { expect(await Bun.file(join(dir, "late")).exists()).toBe(false) })),
      Effect.ensuring(Effect.promise(() => rm(dir, { recursive: true })))
    )
  })))
