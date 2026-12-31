import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { Data, Effect } from "effect"
import { sweepHomes } from "./agent-home"

export class SandboxError extends Data.TaggedError("SandboxError")<{
  message: string
  cause?: unknown
}> {}

const label = "io.codecaine.gc-engine.owner"

// The host only runs fixed commands with separate arguments. Model input runs in the guest.
function host(command: "podman" | "cp" | "rm", args: string[], input = "", timeout = 90_000) {
  return Effect.tryPromise({
    try: (signal) => new Promise<string>((resolve, reject) => {
      const child = execFile(command, args, {
        signal, timeout, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL"
      }, (error, stdout, stderr) => {
        if (error) reject(new SandboxError({
          message: (stderr || stdout || `${command} ${args[0]} failed (${error.code || error.signal})`).slice(0, 4000),
          cause: error
        }))
        else resolve(stdout)
      })
      child.stdin?.on("error", () => { /* execFile reports an early exit */ }).end(input)
    }),
    catch: cause => cause instanceof SandboxError ? cause : new SandboxError({ message: `Cannot run ${command}`, cause })
  })
}

const copies = resolve("runtime/gc-engine")
const discard = (name: string) => host("rm", ["-rf", "--", resolve(copies, name)])
const remove = (name: string) => host("podman", ["rm", "--force", "--time=0", "--ignore", name]).pipe(Effect.retry({ times: 2 }))

export const ownerAlive = (pid: string | number) => existsSync(`/proc/${pid}`)

export const sweep = Effect.gen(function* () {
  yield* Effect.tryPromise(sweepHomes)
  const lines = yield* host("podman", ["ps", "-a", "--filter", `label=${label}`, "--format", `{{.ID}} {{.Label "${label}"}}`])
  for (const line of lines.trim().split("\n")) {
    const [id, pid] = line.split(" ")
    if (id && /^\d+$/.test(pid) && !ownerAlive(pid)) yield* remove(id)
  }
  // A crash can leave a copy even before podman has started.
  if (existsSync(copies)) for (const name of yield* Effect.tryPromise(() => readdir(copies))) {
    const match = /^gc-engine-(\d+)-[a-f0-9-]{36}$/.exec(name)
    if (match && !ownerAlive(match[1])) yield* discard(name)
  }
})

export interface SandboxConfig {
  image: string
  game?: string
  commandSeconds: number
  profile?: "worker" | "build"
}

export const sandbox = Effect.fn("engine.sandbox")(function* (config: SandboxConfig) {
  const name = `gc-engine-${process.pid}-${crypto.randomUUID()}`
  const volumes: string[] = []
  const dir = resolve(copies, name)
  const source = config.game
  if (source) {
    const game = yield* Effect.tryPromise(() => realpath(source))
    yield* Effect.tryPromise(() => mkdir(copies, { recursive: true, mode: 0o700 }))
    // Finalizers run in reverse order. Unmount the game before deleting its copy.
    yield* Effect.addFinalizer(() => discard(name).pipe(Effect.orDie))
    yield* Effect.uninterruptible(host("cp", ["-a", "--reflink=always", "--", game, dir]))
    volumes.push("--volume", `${dir}:/work`, "--volume", `${game}/build/gc-base:/work/build/gc-base:ro`)
  }
  // Register this before run. Podman can create a container even when run fails.
  yield* Effect.addFinalizer(() => remove(name).pipe(Effect.orDie))
  const small = config.profile === "worker"
  // Podman's optional --init needs catatonit. Both worker images already have Python.
  // PID 1 must reap orphaned shell children or zombies consume the task allowance.
  const init = small
    ? ["--entrypoint=python3", config.image, "-c", "import signal; signal.signal(signal.SIGCHLD, signal.SIG_IGN); signal.pause()"]
    : ["--entrypoint=sleep", config.image, "infinity"]
  yield* Effect.uninterruptible(host("podman", ["run", "-d", "--name", name, "--label", `${label}=${process.pid}`,
    "--pull=never", "--http-proxy=false", "--network=none",
    ...small ? ["--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64"] : ["--cpus=4", "--memory=2g"],
    ...volumes,
    "--workdir=/work", ...init]))

  // The in-guest timeout owns the process group, even if the Podman client dies.
  const exec = (argv: string[], input = "", seconds = config.commandSeconds) => host("podman", [
    "exec", "-i", name, "timeout", "--kill-after=2", String(seconds), ...argv
  ], input, (seconds + 10) * 1000)

  return { ...commands(name, exec, config.commandSeconds), dir }
})

export type Execute = (argv: string[], input?: string, seconds?: number) => Effect.Effect<string, SandboxError>

export function commands(name: string, exec: Execute, commandSeconds: number) {
  const gc = (args: string[], input?: string) => {
    const command = ["/opt/gc/gc", ...args]
    if (args[0] === "check") return exec(command, "", Math.max(120, commandSeconds))
    if (input === undefined) return exec(command)
    return exec(["sh", "-ec", `p=$(mktemp); trap 'rm -f "$p"' EXIT; cat > "$p"; "$@" "$p"`, "gc", ...command], input)
  }
  return { name, exec, gc }
}

export type Sandbox = ReturnType<typeof commands>
