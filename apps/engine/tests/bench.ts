import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { BunRuntime } from "@effect/platform-bun"
import { Effect, Config } from "effect"
import { sandbox, sweep } from "../sandbox"

const memory = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]) / 1024
const stats = (ms: number[]) => {
  ms.sort((a, b) => a - b)
  return { median: ms[49], p95: ms[94], max: ms[99] }
}

Effect.gen(function* () {
  yield* sweep
  const image = yield* Config.String("ENGINE_IMAGE").pipe(Config.withDefault("gc-worker"))
  const game = yield* Config.String("ENGINE_GAME").pipe(Config.withDefault(`${homedir()}/kb-scratch/gamecube-decomp-harness-redesign/state/sms`))
  const available = memory()
  const t0 = Date.now()
  const boxes = yield* Effect.forEach(Array.from({ length: 100 }), () => Effect.gen(function* () {
    const t = Date.now()
    const box = yield* sandbox({ image, ...(game && { game }), commandSeconds: 15 })
    return { box, ms: Date.now() - t }
  }), { concurrency: 10 })
  const ready = Date.now()
  const delta = available - memory()
  const times = yield* Effect.forEach(boxes, ({ box }) => Effect.gen(function* () {
    const start = Date.now()
    const output = yield* box.exec(["sh", "-ec", "test -s build/GMSJ01/report.json; git rev-parse HEAD"])
    return { ms: Date.now() - start, rev: output.trim() }
  }), { concurrency: 10 })
  const elapsed = Date.now() - ready
  const usage = yield* Effect.forEach(boxes, ({ box }) => box.exec(["sh", "-ec",
    "cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max"]), { concurrency: 10 })
  console.log(JSON.stringify({ image, count: times.length, concurrency: 10, revision: [...new Set(times.map(t => t.rev))],
    startupMs: ready - t0, startMs: stats(boxes.map(b => b.ms)), commandsMs: elapsed, commandMs: stats(times.map(t => t.ms)),
    availableDeltaMiB: Math.round(delta), guestMiB: usage.reduce((sum, s) => sum + parseInt(s), 0) / 1048576,
    limits: [...new Set(usage.map(s => s.trim().split("\n").slice(1).join(" / ")))] }))
}).pipe(Effect.scoped, BunRuntime.runMain)
