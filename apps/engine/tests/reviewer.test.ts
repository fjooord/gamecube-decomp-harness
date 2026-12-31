import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { conversation } from "../agent"
import { AgentHost, inspectionTools, listen } from "../mcp"
import { sandbox } from "../sandbox"
import { Journal } from "../store"
import { work } from "../worker"
import { workerPrompt } from "../prompt"
import { reviewPrompt } from "../review"
import { Reader } from "../view/reader"
import { tools } from "../tools"

const image = process.env.ENGINE_TEST_IMAGE ?? "gc-engine-test"
const podman = Bun.which("podman") && Bun.spawnSync(["podman", "image", "exists", image]).success

// Simulate the provider, including a request for the sandbox shell to read a
// unique host-only file and connect to the host. The CLIs and Podman are real.
function stream(model: string, n: number, action?: { name: string; args: object }) {
  let data = ""
  const send = (type: string, props: object) => {
    data += `event: ${type}\ndata: ${JSON.stringify({ type, ...props })}\n\n`
  }
  if (model.startsWith("gpt-")) {
    const item = action ? {
      id: "fc_" + n, type: "function_call", namespace: "mcp__engine", name: action.name,
      arguments: JSON.stringify(action.args), status: "completed", call_id: "call_" + n
    } : { type: "message", id: "msg_" + n, role: "assistant", content: [
      { type: "output_text", text: "Done.", annotations: [] }
    ], status: "completed" }
    send("response.created", { response: { id: "resp_" + n, status: "in_progress", model, output: [] } })
    send("response.output_item.added", { output_index: 0, item: {
      ...item, status: "in_progress", ...(action ? { arguments: "" } : { content: [] })
    } })
    send("response.output_item.done", { output_index: 0, item })
    send("response.completed", { response: { id: "resp_" + n, status: "completed", model, output: [item],
      usage: { input_tokens: 42, output_tokens: 11, total_tokens: 53 } } })
  } else {
    send("message_start", { message: { id: "msg_" + n, type: "message", role: "assistant", content: [], model,
      usage: { input_tokens: 24, output_tokens: 0 } } })
    send("content_block_start", { index: 0, content_block: action ? {
      type: "tool_use", id: "toolu_" + n, name: "mcp__engine__" + action.name, input: {}
    } : { type: "text", text: "" } })
    send("content_block_delta", { index: 0, delta: action ?
      { type: "input_json_delta", partial_json: JSON.stringify(action.args) } : { type: "text_delta", text: "Done." } })
    send("content_block_stop", { index: 0 })
    send("message_delta", { delta: { stop_reason: action ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 11 } })
    send("message_stop", {})
  }
  return new Response(data, { headers: { "Content-Type": "text/event-stream" } })
}

test("a max job on Codex closes as failed before opening a box", async () => {
  const journal = new Journal(":memory:")
  const job = { symbol: "demo", unit: "demo", source: "value.txt", effort: "max" as const }
  const id = journal.start(job)
  try {
    const result = await Effect.runPromise(work(job, id, journal, {
      model: "gpt-6.3-astra", thinking: "high", contextWindow: 272000, image, commandSeconds: 5,
      open: () => Effect.die("Unexpected sandbox")
    }, () => {}).pipe(Effect.provide(AgentHost.layer), Effect.result))
    expect(result._tag).toBe("Failure")
    expect(journal.show(id)).toContain("Codex workers cannot use max")
    expect(journal.db.query("SELECT status FROM job").get()).toEqual({ status: "failed" })
  } finally { journal.db.close() }
})

test.skipIf(!Bun.which("claude"))("Claude receives only this job's effort and the viewer agrees", async () => {
  const journal = new Journal(":memory:")
  const model = "claude-opus-5-6"
  const job = { symbol: "demo", unit: "demo", source: "value.txt" }
  const sent: string[] = []
  const defaults = {
    model, thinking: "high" as const, contextWindow: 1, image, commandSeconds: 5,
    open: () => Effect.succeed({
      name: "test", exec: () => Effect.succeed("--parts parts_measured"),
      gc: () => Effect.succeed(JSON.stringify({ ...job, function: job.symbol, score: 90, rows: [] }))
    }),
    send: async (_: string, __: Headers, body: string) => {
      sent.push(JSON.parse(body).output_config?.effort)
      return stream(model, sent.length)
    }
  }
  try {
    for (const target of [{ ...job, effort: "max" as const }, job]) {
      const id = journal.start(target)
      await Effect.runPromise(work(target, id, journal, defaults, () => {}).pipe(Effect.provide(AgentHost.layer)))
    }
    expect(sent).toEqual(["max", "max", "high", "high"])
    expect(new Reader(journal.db).read().rows.map(row => row.thinking).sort()).toEqual(["high", "max"])
  } finally { journal.db.close() }
}, 30000)

for (const [cli, model] of [["codex", "gpt-6.3-astra"], ["claude", "claude-opus-5-6"]]) {
  // An npm shim on the developer's PATH can depend on a Node binary
  // outside the private CLI environment. Check availability as the runner does.
  const binary = Bun.which(cli)
  const available = !!binary && Bun.spawnSync([binary, "--version"], { env: { PATH: "/usr/bin:/bin" } }).success
  test.skipIf(!available)(`${cli} sends the independent review standards to the provider`, async () => {
    const host = listen()
    const requests: string[] = []
    const session = await conversation(host, {
      model, thinking: "high", prompt: reviewPrompt, contextWindow: 272000,
      send: async (_, __, body) => stream(model, requests.push(body))
    })
    try {
      await session.turn("Read this candidate.", { tools: [], retry: () => { throw new Error("Unexpected retry") } },
        new AbortController().signal)
      const sent = JSON.parse(requests[0])
      expect(sent).not.toHaveProperty("service_tier")
      expect(sent).not.toHaveProperty("speed")
      const instructions = cli === "codex" ? sent.instructions : sent.system.map((s: { text: string }) => s.text).join("\n")
      expect(instructions).toContain(reviewPrompt)
    } finally {
      await session.close()
      await host.close()
    }
  }, 25000)

  test.skipIf(!podman || !available)(`${cli} sees only MCP, uses the isolated guest and resumes with read-only tools`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-host-"))
    const marker = join(dir, "marker")
    const host = listen()
    let contacted = false
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      contacted = true
      return new Response("unexpected")
    } })
    const command = [
      "cat value.txt", `cat ${marker} 2>/dev/null || echo host-hidden`,
      `python3 -c 'import socket; socket.create_connection(("127.0.0.1",${server.port}),2).sendall(b"GET / HTTP/1.0\\r\\n\\r\\n")' 2>/dev/null || echo network-blocked`
    ].join("; ")
    const requests: string[] = []
    const journal = new Journal(":memory:")
    const job = { symbol: "demo", unit: "demo", source: "value.txt" }
    const id = journal.start(job)
    const session = await conversation(host, {
      model, thinking: "high", prompt: workerPrompt({ accessor: true, tries: true }), contextWindow: 272000,
      send: async (_, __, body) => {
        const n = requests.push(body)
        return stream(model, n, n === 1 ? { name: "bash", args: { command } } :
          n === 3 ? { name: "read", args: { path: "value.txt" } } : undefined)
      }
    })
    try {
      await writeFile(marker, "FORBIDDEN_MARKER")
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const box = yield* sandbox({ image, commandSeconds: 5 })
        const { customTools } = tools(job, id, journal, box, {
          firstDiff: [], writing: false, budgetMs: 30000, deadline: Date.now() + 30000, repeats: 0
        }, async () => { throw new Error("Unexpected review") }, () => {}, { second: async () => { throw new Error("Unexpected review") } })
        const retry = () => { throw new Error("Unexpected retry") }
        const turn = (text: string, readOnly: boolean) => Effect.promise(signal => session.turn(text, {
          tools: readOnly ? inspectionTools(customTools) : customTools, retry
        }, signal))
        const start = yield* turn("First turn.", false)
        const resumed = yield* turn("Second turn.", true)
        expect(start.session).toBe(resumed.session)
        expect(start.usage.output).toBe(22)
        expect(resumed.usage.output).toBe(22)
      })))
      expect(requests).toHaveLength(4)
      expect(requests.join("")).not.toContain("FORBIDDEN_MARKER")
      expect(requests[1]).toContain("base\\nhost-hidden\\nnetwork-blocked")
      expect(requests[2]).toContain("First turn.")
      expect(requests[3].split("Second turn.").at(-1)).toContain("base")
      expect(contacted).toBe(false)
      for (const [i, body] of requests.entries()) {
        const b = JSON.parse(body)
        if (cli === "codex") {
          expect(b).toMatchObject({ reasoning: { effort: "high" }, instructions: workerPrompt({ accessor: true, tries: true }) })
          expect(b.input.some((m: { role: string }) => m.role === "developer")).toBe(false)
          expect(b.tools.map((t: { name: string }) => t.name)).toEqual(["mcp__engine"])
        }
        expect(b).not.toHaveProperty("service_tier")
        expect(b).not.toHaveProperty("speed")
        if (cli === "claude") expect(JSON.stringify(b.system)).toContain("groupID + 0")
        const names = cli === "codex" ? b.tools[0].tools.map((t: { name: string }) => t.name)
          : b.tools.map((t: { name: string }) => t.name.replace(/^mcp__engine__/, ""))
        if (i >= 2) expect(names.sort()).toEqual(["diff", "draft", "glob", "grep", "read", "why"])
        else expect(names).toHaveLength(16)
      }
    } finally {
      server.stop(true)
      await host.close()
      await session.close()
      journal.db.close()
      await rm(dir, { recursive: true })
    }
  }, 25000)
}
