import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { Data, Effect } from "effect"

export class SandboxError extends Data.TaggedError("SandboxError")<{
  message: string
  cause?: unknown
}> {}

const label = "io.codecaine.gc-engine.owner"

// Pass code, patches and paths only to the guest. Never invoke a host shell.
function podman(args: string[], input = "", timeout = 90_000) {
  return Effect.tryPromise({
    try: (signal) => new Promise<string>((resolve, reject) => {
      const child = execFile("podman", args, {
        signal, timeout, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL"
      }, (error, stdout, stderr) => {
        if (error) reject(new SandboxError({
          message: (stderr || stdout || `podman ${args[0]} failed (${error.code || error.signal})`).slice(0, 4000),
          cause: error
        }))
        else resolve(stdout)
      })
      child.stdin?.on("error", () => { /* execFile reports an early exit */ }).end(input)
    }),
    catch: cause => cause instanceof SandboxError ? cause : new SandboxError({ message: "Cannot run podman", cause })
  })
}

const remove = (name: string) => podman(["rm", "--force", "--time=0", "--ignore", name]).pipe(Effect.retry({ times: 2 }))

export const ownerAlive = (pid: string | number) => existsSync(`/proc/${pid}`)

export const sweep = Effect.gen(function* () {
  const lines = yield* podman(["ps", "-a", "--filter", `label=${label}`, "--format", `{{.ID}} {{.Label "${label}"}}`])
  for (const line of lines.trim().split("\n")) {
    const [id, pid] = line.split(" ")
    if (id && /^\d+$/.test(pid) && !ownerAlive(pid)) yield* remove(id)
  }
})

export interface SandboxConfig {
  image: string
  game?: string
  commandSeconds: number
}

export const sandbox = Effect.fn("engine.sandbox")(function* (config: SandboxConfig) {
  const name = `gc-engine-${crypto.randomUUID()}`
  // Register this before run. Podman can create a container even when run fails.
  yield* Effect.addFinalizer(() => remove(name).pipe(Effect.orDie))
  yield* Effect.uninterruptible(podman(["run", "-d", "--name", name, "--label", `${label}=${process.pid}`,
    "--pull=never", "--http-proxy=false", "--network=none", "--cpus=4", "--memory=2g",
    ...config.game ? ["--volume", `${config.game}:/work:O`,
      "--volume", `${config.game}/build/gc-base:/work/build/gc-base:ro`] : [],
    "--workdir=/work", "--entrypoint=sleep", config.image, "infinity"]))

  // The in-guest timeout owns the process group, even if the Podman client dies.
  const exec = (argv: string[], input = "", seconds = config.commandSeconds) => podman([
    "exec", "-i", name, "timeout", "--kill-after=2", String(seconds), ...argv
  ], input, (seconds + 10) * 1000)

  const gc = (args: string[], input?: string) => {
    const command = ["/opt/gc/gc", ...args]
    if (args[0] === "check") return exec(command, "", Math.max(120, config.commandSeconds))
    if (input === undefined) return exec(command)
    return exec(["sh", "-ec", `p=$(mktemp); trap 'rm -f "$p"' EXIT; cat > "$p"; "$@" "$p"`, "gc", ...command], input)
  }
  return { name, exec, gc }
})

export type Sandbox = Effect.Success<ReturnType<typeof sandbox>>
