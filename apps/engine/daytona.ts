import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Queue, Schedule, Semaphore } from "effect"
import { type VersionBundle, version } from "./game-version"
import { commands, reap, SandboxError, type Execute } from "./sandbox"

// Inject the agent's @daytona/sdk 2.12.0 client.v2. The engine never loads credentials.
// The image is private to the project. Pin the immutable ID, never a registry tag.
const owner = "gc-engine-worker"
const image = "img_WsreSwhnNhEu91MBVCg2dy"
const resources = { cpu: 0.125, cpuMax: 0.5, memory: 0.5, memoryMax: 0.5, diskMax: 0.5 }
// Daytona stops idle boxes in batches about two minutes apart. A late stop can hit
// a box that is already working again after a model pause, and that job is lost.
// Keep the limit longer than any normal pause. The lifetime still deletes the box.
const idle = 1800
const slots = 100

// Give search and the accessor test a disposable /work without asking an
// unprivileged child to map uid 0. Only fixed engine commands use this mount.
// Drop all capabilities before starting the supervisor, search or any compiler.
const searchMount = `set -eu
mount -t tmpfs tmpfs /mnt
mkdir /mnt/upper /mnt/tmp /mnt/base
mount --bind /work/build/gc-base /mnt/base
mount -t overlay overlay -o lowerdir=/work,upperdir=/mnt/upper,workdir=/mnt/tmp,userxattr /work
mount --bind /mnt/base /work/build/gc-base
cd /work
export GC_SEARCH_PRIVATE=1 ACCESSOR_TWIN=1
exec "$@"`

// The image archive can round a timestamp up by a few nanoseconds. Ninja
// compares these outputs with .ninja_deps and would recompile the whole game.
// Restore the packaged version before the builder installs any newer files.
const prepareImage = `python3 -I - <<'PY'
import json, os, subprocess
with open("/opt/gc/times.json") as f:
    for path, stamp in json.load(f).items():
        if path.startswith("build/GMSJ01/") and path.endswith((".o", "config.json", ".mch")):
            os.utime(path, ns=(stamp, stamp))

def plan():
    return subprocess.check_output(["ninja", "-n"], text=True).splitlines()

if plan() != ["[1/1] PROGRESS"]:
    raise RuntimeError("The prepared image has pending builds")
source = "src/MoveBG/MapObjTown.cpp"
before = os.stat(source)
try:
    os.utime(source)
    if plan() != ["[1/3] MWCC build/GMSJ01/src/MoveBG/MapObjTown.o", "[2/3] REPORT", "[3/3] PROGRESS"]:
        raise RuntimeError("One source edit must rebuild only its object and report")
finally:
    os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
PY`

interface ProcessHandle {
  wait(options: { timeoutSeconds: number, signal: AbortSignal }): Promise<{ exitCode?: number }>
  logs(options: { cursor?: string, signal: AbortSignal }): Promise<{
    items: readonly { channel: string, data: string }[], eof: boolean, nextCursor: string, truncatedHead: boolean
  }>
}

interface Box {
  process: {
    list(options: { tag: string }): Promise<{ items: readonly { id: string }[] }>
    connect(id: string): ProcessHandle
    killAll(options: { tag: string, timeoutSeconds: number }): Promise<readonly string[]>
  }
  readonly id: string
  readonly state: string
  readonly labels?: Readonly<Record<string, string>> | undefined
  fs: { writeBytes(path: string, data: Uint8Array): Promise<void> }
  refreshData(): Promise<void>
  updateLifecyclePolicy(options: { timeoutSeconds: number }): Promise<unknown>
  start(options: { timeoutSeconds: number }): Promise<void>
  delete(options: { timeoutSeconds: number }): Promise<void>
  exec(command: { argv: string[] }, options: {
    cwd: string, executionTimeoutSeconds: number, timeoutSeconds: number, tag?: string, signal?: AbortSignal
  }): Promise<{ exitCode?: number, stdout: string, stderr: string }>
}

interface Create {
  labels: Record<string, string>
  idempotencyKey: string
  resources: typeof resources
  createTimeoutSeconds: number
  waitSeconds: number
  persistent: true
  networkPolicy: { blockAll: true }
  lifecyclePolicy: { timeoutSeconds: number, onTimeout: "delete", idleExpirySeconds: number, onIdleTimeout: "stop" }
}

export interface DaytonaV2 {
  create(image: string, options: Create): Promise<Box>
  list(options: { limit: number, cursor?: string }): Promise<{ items: readonly Box[], nextCursor?: string | undefined }>
}

// SDK errors can contain HTTP headers. Keep them out of the journal and traces.
function request<A>(operation: string, run: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: error => error instanceof SandboxError ? error : new SandboxError({ message: `Daytona ${operation} failed` })
  })
}

// A late or duplicate delivery cannot start the user command after cleanup.
// The supervisor confirms it has reaped even detached children via stderr.
const supervise = `import sys
tag = sys.argv.pop(1)
open("/tmp/gc-exec-" + tag, "x").close()
${reap("sys.stderr.write(tag)")}`

async function retry<A>(attempt: () => Promise<A>, signal?: AbortSignal) {
  const until = Date.now() + 60000
  for (let i = 0; ; i++) {
    signal?.throwIfAborted()
    try { return await attempt() }
    catch (e) {
      if (!transient(e)) throw e
      const after = e && typeof e === "object" && "retryAfterSeconds" in e ? Number(e.retryAfterSeconds) * 1000 : 0
      const ms = Math.max(after || 0, 0) + Math.min(5000, 200 * 2 ** i) * (0.5 + Math.random() / 2)
      if (Date.now() + ms >= until) throw e
      await sleep(ms, undefined, { signal })
    }
  }
}

function transient(e: unknown) {
  if (e instanceof SandboxError) return false
  const code = status(e)
  return code === undefined || [429, 502, 503, 504].includes(code) ||
    (!!e && typeof e === "object" && "code" in e && e.code === "PROCESS_KILL_INCOMPLETE")
}

// One round trip normally. On a lost reply, look up the original tag and
// read its result. Only a refused start with no process may be sent again.
async function runCommand(box: Box, argv: string[], tag: string, seconds: number, signal: AbortSignal) {
  const timeoutSeconds = Math.ceil(seconds) + 13
  let failure: unknown
  return retry(async () => {
    if (failure) {
      const { items } = await box.process.list({ tag })
      signal.throwIfAborted()
      if (items.length) {
        const handle = box.process.connect(items[0].id)
        const result = await handle.wait({ timeoutSeconds, signal })
        let stdout = "", stderr = "", cursor: string | undefined
        for (;;) {
          const page = await handle.logs({ signal, ...(cursor && { cursor }) })
          // Like SDK exec, keep the newest retained frames (up to 8 MiB).
          for (const frame of page.items) {
            if (frame.channel === "stdout") stdout += frame.data
            if (frame.channel === "stderr") stderr += frame.data
          }
          if (page.eof) return { ...result, stdout, stderr }
          if (!page.nextCursor || page.nextCursor === cursor)
            throw new SandboxError({ message: "Incomplete Daytona output" })
          cursor = page.nextCursor
        }
      }
      if (status(failure) !== 429) throw failure
    }
    try {
      return await box.exec({ argv }, {
        cwd: "/work", tag, signal, executionTimeoutSeconds: Math.ceil(seconds) + 3, timeoutSeconds
      })
    } catch (e) { failure = e; throw e }
  }, signal)
}

function status(e: unknown) {
  return typeof e === "object" && e && "statusCode" in e && typeof e.statusCode === "number" ? e.statusCode : undefined
}

async function remove(box: Box) {
  for (const wait of [0, 5000, 15000]) {
    if (wait) await Bun.sleep(wait)
    try {
      await box.delete({ timeoutSeconds: 60 })
      return
    } catch (error) {
      if (status(error) === 404) return
      if (wait === 15000 || ![undefined, 409, 429, 502, 503, 504].includes(status(error))) throw error
    }
  }
}

async function sweep(client: DaytonaV2, run: string, ticket?: string) {
  const found: Box[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await client.list({ limit: 100, ...(cursor && { cursor }) })
    for (const box of page.items) {
      const labels = box.labels
      if (labels?.owner === owner && labels.run === run && (!ticket || labels.ticket === ticket)) found.push(box)
    }
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new SandboxError({ message: "Incomplete Daytona inventory" })
    if (cursor) seen.add(cursor)
  } while (cursor)
  const results = await Promise.allSettled(found.map(remove))
  if (results.some(r => r.status === "rejected")) throw new SandboxError({ message: "Daytona cleanup incomplete" })
}

async function ready(box: Box) {
  for (const delay of [0, 1000, 2000, 4000, 8000]) {
    if (delay) await Bun.sleep(delay)
    await box.refreshData()
    if (box.state === "started") return
    if (box.state === "stopped") {
      try { await box.start({ timeoutSeconds: 30 }); return }
      catch (e) { if (status(e) !== 409) throw e }
    }
  }
  throw new SandboxError({ message: "Daytona sandbox did not start" })
}

// One outer scope per engine run, one inner scope per job. A run ID is unique
// to a single engine and must be saved by the caller before the first create.
export const daytonaRun = Effect.fn("engine.daytonaRun")(function* (
  client: DaytonaV2, run: string, lifetimeSeconds = 2400
) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(run) || !Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > 2400)
    return yield* new SandboxError({ message: "Invalid Daytona run or lifetime" })
  const clean = request("sweep", () => sweep(client, run))
  yield* clean
  let closed = false
  yield* Effect.addFinalizer(() => {
    closed = true
    return clean.pipe(Effect.orDie)
  })

  const available = yield* Queue.bounded<number>(slots)
  const offset = crypto.getRandomValues(new Uint32Array(1))[0] % slots
  yield* Queue.offerAll(available, Array.from({ length: slots }, (_, i) => (offset + i) % slots + 1))
  return Effect.fn("engine.daytonaSandbox")(function* (
    game: string, waiting: (detail: { reason: string, retryMs: number }) => void, bundle?: VersionBundle, commandSeconds = 120
  ) {
    if (closed) return yield* new SandboxError({ message: "Daytona run closed" })
    const snapshot = yield* version(game, bundle)
    if (Queue.sizeUnsafe(available) === 0) waiting({ reason: "All 100 slots in use", retryMs: 0 })
    const slot = yield* Effect.acquireRelease(Queue.take(available), n => Queue.offer(available, n), { interruptible: true })
    // Daytona permits duplicate names. A project-wide idempotency key stays
    // reserved until deletion. Another ticket conflicts instead of creating
    // a second box for the same slot, even across simultaneous engines.
    const ticket = crypto.randomUUID()
    const options: Create = {
      labels: { owner, run, ticket, slot: String(slot) }, idempotencyKey: `gc-engine-worker-${slot}`,
      resources, createTimeoutSeconds: 30, waitSeconds: 35, persistent: true, networkPolicy: { blockAll: true },
      lifecyclePolicy: { timeoutSeconds: lifetimeSeconds, onTimeout: "delete", idleExpirySeconds: idle, onIdleTimeout: "stop" }
    }

    let owned: Box | undefined
    yield* Effect.addFinalizer(() => request("delete", async () => {
      if (owned) return remove(owned)
      // A create response can be lost before the list catches up.
      await Bun.sleep(10000)
      await sweep(client, run, ticket)
    }).pipe(Effect.orDie))
    let attempt = 0
    while (!owned) {
      const result = yield* request("create", async () => {
        try {
          const b = await client.create(image, options)
          await b.refreshData()
          if (b.labels?.ticket !== ticket || b.labels.run !== run || b.labels.owner !== owner)
            return { reason: "Slot already occupied", delay: 0 }
          return { box: b }
        } catch (e) {
          const code = status(e)
          if (code && ![408, 409, 429, 500, 502, 503, 504].includes(code) &&
              !(e && typeof e === "object" && "code" in e && e.code === "LIMIT_EXCEEDED")) throw e
          const delay = e && typeof e === "object" && "retryAfterSeconds" in e ? Number(e.retryAfterSeconds) * 1000 : 0
          return { reason: code ? "HTTP " + code : "Daytona unavailable", delay: delay || 0 }
        }
      }).pipe(Effect.uninterruptible)
      if (result.box) owned = result.box
      else {
        const retryMs = Math.max(result.delay, Math.ceil((0.75 + Math.random() * 0.25) * Math.min(30000, 1000 * 2 ** attempt++)))
        waiting({ reason: result.reason, retryMs })
        yield* Effect.sleep(retryMs)
      }
    }
    const box = owned
    // The coding clock pauses during gateway retries. Renew the crash cleanup
    // timer while this scope owns the box, even when no commands are running.
    yield* Effect.forkScoped(Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(lifetimeSeconds * 500)
        yield* request("renew", () => box.updateLifecyclePolicy({ timeoutSeconds: lifetimeSeconds }))
          .pipe(Effect.retry(Schedule.spaced("10 seconds")))
      }
    }))
    const protect = "mount --bind build/gc-base build/gc-base && mount -o remount,bind,ro build/gc-base"
    const setup = async (script: string) => {
      const result = await box.exec({ argv: ["sh", "-ec", script, "setup", snapshot.revision] }, {
        cwd: "/work", executionTimeoutSeconds: 120, timeoutSeconds: 130
      })
      if (result.exitCode !== 0) throw new SandboxError({ message: "Cannot prepare Daytona game" })
    }
    yield* request("prepare", async () => {
      if (box.state !== "started") await ready(box)
      await setup(prepareImage)
      if (snapshot.update) {
        await box.fs.writeBytes("/tmp/game-update", snapshot.update.bytes)
        const installed = await box.exec({
          argv: ["sh", "-ec", 'exec </tmp/game-update; rm /tmp/game-update; exec "$@"', "install", ...snapshot.update.install]
        }, { cwd: "/work", executionTimeoutSeconds: 60, timeoutSeconds: 70 })
        if (installed.exitCode !== 0 || installed.stdout.trim() !== snapshot.revision)
          throw new SandboxError({ message: "Game bundle installation failed" })
      }
      await setup('git config core.abbrev 8 && test "$(git rev-parse HEAD)" = "$1" && test "$(cat build/gc-base/revision)" = "$1" && ' + protect)
    })

    let last = Date.now()
    const serial = yield* Semaphore.make(1)
    let usable = true
    const prepare = (argv: string[], input: string, seconds: number, tag: string) => request("command", async signal => {
      if (!usable) throw new SandboxError({ message: "Cannot run a command after uncertain Daytona cleanup" })
      if (!Number.isFinite(seconds) || seconds <= 0 || closed)
        throw new SandboxError({ message: "Invalid command timeout or expired Daytona run" })
      if (Date.now() - last >= idle * 1000) {
        await ready(box)
        await setup("mountpoint -q build/gc-base || { " + protect + "; }")
      }
      // Pass input as data, never interpolated shell source. Do not replay a
      // command on a transport error: it may have already changed the tree.
      const command = ["setpriv", "--bounding-set=-all", "--no-new-privs", "python3", "-IS", "-c", supervise, tag,
        "timeout", "--kill-after=2", String(seconds), ...argv]
      if (argv[0] === "/opt/gc/search" || argv[0] === "/opt/gc/accessor")
        command.unshift("unshare", "--mount", "--propagation", "private", "sh", "-c", searchMount, "search")
      const large = Buffer.byteLength(input) > 64000
      const file = "/tmp/" + crypto.randomUUID()
      if (large) await retry(() => box.fs.writeBytes(file, Buffer.from(input)), signal)
      return large ? ["sh", "-ec", 'exec 0<"$1"; rm "$1"; shift; exec "$@"', "stdin", file, ...command] : input ? ["sh", "-ec", 'printf %s "$1" | base64 -d | (shift; exec "$@")', "stdin",
        Buffer.from(input).toString("base64"), ...command] : command
    })

    const exec: Execute = (argv, input = "", seconds = commandSeconds) => serial.withPermit(Effect.gen(function* () {
      const tag = crypto.randomUUID()
      const args = yield* prepare(argv, input, seconds, tag)
      let reaped = false
      const result = yield* request("command", async signal => {
        const r = await runCommand(box, args, tag, seconds, signal)
        reaped = r.stderr.endsWith(tag)
        return { ...r, stderr: reaped ? r.stderr.slice(0, -tag.length) : r.stderr }
      }).pipe(Effect.ensuring(Effect.promise(async () => {
        if (!reaped) {
          // Block a delayed start, then wait for the entire tag to stop.
          // If either fails we cannot safely check or edit this tree again.
          try {
            await retry(async () => {
              try {
                await box.fs.writeBytes("/tmp/gc-exec-" + tag, new Uint8Array([1]))
              } finally {
                // Even if the file API is down, stop any running writer.
                await box.process.killAll({ tag, timeoutSeconds: 10 })
              }
            })
          } catch { usable = false }
        }
        last = Date.now()
      })))
      if (!usable) return yield* new SandboxError({ message: "Daytona command cleanup failed" })
      if (result.exitCode !== 0) return yield* new SandboxError({
        message: (result.stderr || result.stdout || "Daytona command failed").slice(0, 4000)
      })
      return result.stdout
    }))
    return commands(box.id, exec, commandSeconds)
  })
})
