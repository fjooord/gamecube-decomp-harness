import { readFileSync } from "node:fs"
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Field 22 of Linux proc stat is the process start time, in clock ticks.
// The command name (field 2) can contain spaces and parentheses.
export function started(pid: string | number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
}

export function newHome() {
  const owner = process.platform === "linux" ? `${process.pid}-${started(process.pid)}-` : ""
  return mkdtemp(join(tmpdir(), "gc-agent-" + owner))
}

export async function sweepHomes() {
  if (process.platform !== "linux") return
  for (const name of await readdir(tmpdir())) {
    const match = /^gc-agent-(\d+)-(\d+)-[a-zA-Z0-9]{6}$/.exec(name)
    if (!match) continue
    try {
      if (started(match[1]) === match[2]) continue
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) continue
    }
    const path = join(tmpdir(), name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.uid === process.getuid?.()) await rm(path, { recursive: true, force: true })
  }
}
