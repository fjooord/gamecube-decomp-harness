import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { Data, Effect, Scope } from "effect"
import { sweepHomes } from "./agent-home"
import type { versionBundle } from "./measure/bundle"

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
  bundle?: ReturnType<typeof versionBundle>
  commandSeconds: number
  triesDirectory?: string | undefined
  profile?: "worker" | "build" | { facts: string }
  cpus?: number
}

// Start with a game version, run commands, remove on scope close. Only the
// local backend knows how a version becomes a writable checkout.
export interface Sandbox {
  name: string
  exec(argv: string[], input?: string, seconds?: number): Effect.Effect<string, SandboxError>
  gc(args: string[], input?: string): Effect.Effect<string, SandboxError>
}

// A process group misses detached jobs. A Linux subreaper adopts even their
// grandchildren and reaps zombies before the next tool can touch the tree.
export const reap = (after = "") => `import ctypes, os, signal, subprocess, sys
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
    sys.exit("Cannot supervise shell processes")
status = subprocess.call(sys.argv[1:])
# Daytona does not expose /proc/.../children. Only scan when a child lives.
while True:
    try:
        if os.waitpid(-1, os.WNOHANG)[0]:
            continue
    except ChildProcessError:
        break
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open("/proc/" + pid + "/stat", "rb") as f:
                stat = f.read().rsplit(b")", 1)[1].split()
            if int(stat[1]) == os.getpid():
                os.kill(int(pid), signal.SIGKILL)
                os.waitpid(int(pid), 0)
        except (FileNotFoundError, ProcessLookupError):
            pass
${after}
sys.exit(status if status >= 0 else 128 - status)`

// Only the private builder gets a writable base. Its copy can outlive the
// container, until the last worker using that version unmounts it.
export const sandbox = Effect.fn("engine.sandbox")(function* (config: SandboxConfig, version?: Scope.Scope) {
  const name = `gc-engine-${process.pid}-${crypto.randomUUID()}`
  const volumes: string[] = []
  const dir = resolve(copies, name)
  const source = config.game
  if (source) {
    const game = yield* Effect.tryPromise(() => realpath(source))
    yield* Effect.tryPromise(() => mkdir(copies, { recursive: true, mode: 0o700 }))
    // Finalizers run in reverse order. Unmount the game before deleting its copy.
    yield* Scope.addFinalizer(version ?? (yield* Effect.scope), discard(name).pipe(Effect.orDie))
    yield* Effect.uninterruptible(host("cp", ["-a", "--reflink=always", "--", game, dir]))
    volumes.push("--volume", `${dir}:/work`)
    if (!version) volumes.push("--volume", `${game}/build/gc-base:/work/build/gc-base:ro`)
  }
  if (config.triesDirectory && config.profile !== "worker")
    volumes.push("--volume", config.triesDirectory + ":/tries:ro")
  if (typeof config.profile === "object") {
    const kit = config.profile.facts
    volumes.push("--volume", `${kit}:/facts:ro`, "--volume", `${kit}/gc:/opt/gc/gc:ro`)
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
    ...small ? ["--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64"] : ["--cpus=" + (config.cpus ?? 4), "--memory=2g"],
    ...volumes,
    "--workdir=/work", ...init]))

  // Restart works even when the PID limit prevents another exec. It keeps
  // the writable layer and mounts, including all unchecked edits.
  const restart = host("podman", ["restart", "--time=0", name]).pipe(Effect.asVoid)
  const exec = (argv: string[], input = "", seconds = config.commandSeconds) => {
    const supervisor = argv[0] === "bash" ? ["nice", "-n", "10", "python3", "-IS", "-c", reap()] : []
    return host("podman", ["exec", "-i", name, ...supervisor,
      "timeout", "--kill-after=2", String(seconds), ...argv], input, (seconds + 30) * 1000).pipe(
      // A killed Podman client leaves the command running inside the guest.
      Effect.onInterrupt(() => restart),
      Effect.catchIf(error => typeof (error.cause as { code?: unknown })?.code !== "number",
        error => restart.pipe(Effect.andThen(Effect.fail(error))))
    )
  }

  return { ...commands(name, exec, config.commandSeconds, restart), dir }
})

export type Execute = (argv: string[], input?: string, seconds?: number) => Effect.Effect<string, SandboxError>

export function commands(name: string, exec: Execute, commandSeconds: number, restart?: Effect.Effect<void, SandboxError>) {
  const gc = (args: string[], input?: string) => {
    const command = ["/opt/gc/gc", ...args]
    if (args[0] === "check") {
      const check = exec(command, "", Math.max(300, commandSeconds))
      if (!restart) return check
      return check.pipe(Effect.catchIf(error => /resource temporarily unavailable|cannot fork|unable to create thread|pids limit/i.test(error.message),
        () => restart.pipe(Effect.andThen(check))))
    }
    if (input === undefined) return exec(command)
    return exec(["sh", "-ec", `p=$(mktemp); trap 'rm -f "$p"' EXIT; cat > "$p"; "$@" "$p"`, "gc", ...command], input)
  }
  return { name, exec, gc } satisfies Sandbox
}
