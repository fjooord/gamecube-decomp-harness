import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"

const script = import.meta.dir + "/bundle.py"

// Both paths belong to the local builder. Only the bytes and the fixed
// receiver command cross the worker boundary. No model input selects a path.
export const versionBundle = (original: string, prepared: string) => Effect.tryPromise(async signal => {
  const { stdout } = await promisify(execFile)("python3", ["-I", script, "pack", resolve(original)], {
    cwd: prepared, signal, encoding: "buffer", maxBuffer: 64 * 1024 * 1024
  })
  return { bytes: stdout, install: ["python3", "-I", "-c", await Bun.file(script).text(), "install"] }
})
