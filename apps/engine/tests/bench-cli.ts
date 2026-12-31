// Linux. Measure idle CLI processes only, without a gateway key or game.
// Real CLIs wait for a synthetic provider. Fake CLIs wait in an MCP call.
import { readFileSync } from "node:fs"
import { Type } from "typebox"
import { conversation } from "../agent"
import { call } from "../fake"
import { listen, type Tool } from "../mcp"

function children(pid: number): number[] {
  const pids = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number)
  return pids.flatMap(p => [p, ...children(p)])
}
function memory(pids: number[]) {
  const total = { Pss: 0, Rss: 0 }
  for (const pid of pids) {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    total.Pss += Number(/^Pss:\s+(\d+)/m.exec(text)?.[1])
    total.Rss += Number(/^Rss:\s+(\d+)/m.exec(text)?.[1])
  }
  return { processes: pids.length, pssMiB: Math.round(total.Pss / 1024), rssMiB: Math.round(total.Rss / 1024) }
}

async function measure(model: string, count: number) {
  const host = listen()
  const control = new AbortController()
  const start = performance.now()
  const times: number[] = []
  const ready = Promise.withResolvers<void>()
  const idle = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    times.push(Math.round(performance.now() - start))
    if (times.length === count) ready.resolve()
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  const tools: Tool[] = [{ name: "read", description: "Read.", inputSchema: Type.Object({}), execute: (_, s) => idle(s) }]
  const jobs = Array.from({ length: count }, async () => {
    const session = await conversation(host, {
      model, thinking: "high", contextWindow: 272000, prompt: "Wait.",
      ...(model === "script" && { script: [call("read", {})] }),
      send: (_, __, ___, signal) => idle(signal)
    })
    try {
      await session.turn("Wait.", { tools, retry: () => {} }, control.signal)
    } catch (e) {
      if (!control.signal.aborted) ready.reject(e)
    } finally { await session.close() }
  })
  const timer = setTimeout(() => ready.reject(new Error(`Only ${times.length} of ${count} ready`)), 60000)
  try {
    await ready.promise
    const pids = children(process.pid)
    if (pids.length < count) throw new Error("Did not find all CLI processes")
    console.log({ model, count, ...memory(pids), enginePssMiB: memory([process.pid]).pssMiB,
      medianMs: times[Math.ceil(count / 2) - 1], p95Ms: times[Math.ceil(count * 0.95) - 1], allMs: times.at(-1) })
  } finally {
    clearTimeout(timer)
    control.abort()
    await Promise.all(jobs)
    await host.close()
    if (children(process.pid).length) throw new Error("CLI process remained after cleanup")
  }
}

await measure("script", 20)
await measure("script", 100)
await measure("gpt-6.3-astra", 20)
await measure("claude-opus-5-6", 20)
