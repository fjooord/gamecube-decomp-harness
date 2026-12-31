import type { Database } from "bun:sqlite"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

type Seal = { bytes: number; sha256: string }
type Evidence = { triesLog?: Seal; fact?: string }
const hash = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex")
const missing = "The log of tries is missing or was cut."

export function importEvidence(db: Database, job: string): Evidence {
  const row = db.query<{ data: string }, [string]>(
    "SELECT data FROM event WHERE job=? AND kind='import' ORDER BY rowid LIMIT 1").get(job)
  if (!row) return {}
  const { triesLog, fact } = JSON.parse(row.data)
  return { triesLog, fact }
}

export function logArgs({ triesLog, fact }: Evidence) {
  return triesLog ? ["--log", "/tries/" + triesLog.sha256, ...(fact ? ["--fact", fact] : [])] : []
}

function prefix(data: Uint8Array, seal: Seal) {
  const bytes = data.subarray(0, seal.bytes)
  if (!bytes.length || bytes.length !== seal.bytes || hash(bytes) !== seal.sha256) throw new Error(missing)
  return bytes
}

// Check the longest prefix ever reserved, including unsuccessful imports. Settling an
// older job must not roll this checkpoint back. Never accept a path from an import.
const recorded = "FROM event WHERE kind='import' AND data->>'$.triesLog' IS NOT NULL"
const read = (db: Database) => Effect.tryPromise({
  try: async () => {
    const file = process.env.ENGINE_TRIES_LOG
    const data = file && await readFile(file)
    if (!data || !data.length || data.at(-1) !== 10) throw new Error(missing)
    const last = db.query<{ seal: string }, []>(`SELECT data->>'$.triesLog' seal ${recorded}
      ORDER BY data->>'$.triesLog.bytes' DESC LIMIT 1`).get()
    if (last) prefix(data, JSON.parse(last.seal))
    return data
  },
  catch: () => new Error(missing)
})

// The import event is authoritative for rechecks, retries, settlements and corrections.
export const importLog = Effect.fn("engine.importLog")(function* (db: Database, fact?: string, previous?: string) {
  if (previous) return importEvidence(db, previous)
  if (!process.env.ENGINE_TRIES_LOG && !fact && !db.query(`SELECT 1 ${recorded} LIMIT 1`).get()) return {}
  const data = yield* read(db)
  return { triesLog: { bytes: data.length, sha256: hash(data) }, ...(fact && { fact }) }
})

// gc must read exactly the bytes that were counted at admission, even if the miner
// appends while a judge reads. Only the private import and builder mount this directory.
export const logDirectory = Effect.fn("engine.logDirectory")(function* (db: Database, request: Evidence | "replay") {
  const seals: Seal[] = request === "replay"
    ? db.query<{ seal: string }, []>(`SELECT DISTINCT data->>'$.triesLog' seal ${recorded}`).all().map(row => JSON.parse(row.seal))
    : request.triesLog ? [request.triesLog] : []
  if (!seals.length) return
  const data = yield* read(db)
  const dir = yield* Effect.acquireRelease(
    Effect.tryPromise(() => mkdtemp(join(tmpdir(), "engine-tries-"))),
    dir => Effect.promise(() => rm(dir, { recursive: true, force: true })))
  for (const seal of seals) yield* Effect.tryPromise(() =>
    writeFile(join(dir, seal.sha256), prefix(data, seal), { mode: 0o400, flag: "wx" }))
  return dir
})
