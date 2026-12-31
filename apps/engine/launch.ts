// Fleet agent entry point. Keep the vendor credential out of the engine's
// environment, subprocesses, command line and error channel.
import { homedir } from "node:os"
import { join } from "node:path"
import { main } from "./cli"
import type { DaytonaV2 } from "./daytona"

async function connect(): Promise<{ v2: DaytonaV2, close(): Promise<void> }> {
  const { Daytona } = await import(join(homedir(), ".claude/skills/toolbox-cloud-sandbox/scripts/sdk.ts"))
  const file = await Bun.file(join(homedir(), "workspace/.env")).text()
  const apiKey = file.match(/^\s*(?:export\s+)?DAYTONA_API_KEY\s*=\s*(.*?)\s*$/m)?.[1]?.replace(/^(['"])(.*)\1$/, "$2")
  if (!apiKey) throw new Error("Missing Daytona credential")
  return new Daytona({ apiKey, events: { enabled: false } })
}

const local = process.env.ENGINE_SANDBOX === "podman"
const client = local ? undefined : await connect().catch(() => {
  console.error("Cannot open Daytona. Check the fleet sandbox skill and DAYTONA_API_KEY in envsync.")
  process.exit(1)
})
main(client)
