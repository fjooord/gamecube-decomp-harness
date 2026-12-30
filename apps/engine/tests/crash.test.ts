import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

test.skipIf(process.platform !== "linux")("SIGKILL of the engine kills its idle CLI and startup reclaims its private home", async () => {
  const cwd = dirname(import.meta.dir)
  const dir = await mkdtemp(join(tmpdir(), "engine-crash-"))
  const env = { ...process.env, TMPDIR: dir }
  const sweep = () => Bun.spawnSync([process.execPath, "-e",
    'import { sweepHomes } from "./agent-home"; await sweepHomes()'], { cwd, env }).exitCode
  const engine = Bun.spawn([process.execPath, "-e", `
    import { conversation } from "./agent"
    import { listen } from "./mcp"
    const child = await conversation(listen(), { model: "script", prompt: "Wait.", thinking: "high",
      contextWindow: 272000, script: [{ waitMs: 60000 }] })
    await child.turn("Wait.", { tools: [], retry() {} }, new AbortController().signal)
  `], { cwd, env, stderr: "inherit" })
  let pid = 0, home = ""
  try {
    const limit = Date.now() + 5000
    while (Date.now() < limit && !home && engine.exitCode === null) {
      for (const p of readFileSync(`/proc/${engine.pid}/task/${engine.pid}/children`, "utf8").trim().split(" ").filter(Boolean)) {
        try {
          const path = dirname(await readlink(`/proc/${p}/cwd`))
          if (path.startsWith(dir + "/") && existsSync(join(path, "session.json"))) {
            pid = Number(p)
            home = path
          }
        } catch { /* The launcher may have just exited. */ }
      }
      if (!home) await Bun.sleep(10)
    }
    expect(home).not.toBe("")
    expect(sweep()).toBe(0)
    expect(existsSync(home)).toBe(true)
    engine.kill("SIGKILL")
    await engine.exited
    for (let n = 0; n < 100 && existsSync(`/proc/${pid}`); n++) await Bun.sleep(10)
    const alive = existsSync(`/proc/${pid}`)
    expect(sweep()).toBe(0)
    expect({ alive, home: existsSync(home) }).toEqual({ alive: false, home: false })
  } finally {
    if (engine.exitCode === null) engine.kill("SIGKILL")
    await engine.exited
    if (pid && existsSync(`/proc/${pid}`)) {
      try { if (dirname(await readlink(`/proc/${pid}/cwd`)) === home) process.kill(pid, "SIGKILL") } catch {}
    }
    await rm(dir, { recursive: true, force: true })
  }
}, 10000)
