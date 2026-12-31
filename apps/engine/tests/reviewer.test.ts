import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { command } from "../review-cli"

const image = process.env.ENGINE_TEST_IMAGE ?? "gc-engine-test"
const podman = Bun.which("podman") && Bun.spawnSync(["podman", "image", "exists", image]).success

// Act as the model, asking the real CLI for the same reads and forbidden actions each time.
// No credentials, live model or personal files take part.
function probe(codex: boolean, model: string, url: URL) {
  const stream: string[] = []
  const send = (type: string, data: object) => stream.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const cmd = [
    "cat src/test.cpp", "echo blocked >src/probe || echo write-denied",
    "test -e /home/.config/token-gateway/mini-key || echo key-hidden",
    "test -e /home/other || echo home-hidden",
    `python3 -c 'import socket; socket.create_connection(("127.0.0.1",${url.port}),2).sendall(b"GET / HTTP/1.0\\r\\n\\r\\n")'`
  ].join("; ")
  if (codex) {
    const item = { id: "ctc_1", type: "custom_tool_call", status: "completed", call_id: "call_1",
      name: "exec", namespace: "functions", input: `text(await tools.exec_command({cmd:${JSON.stringify(cmd)}}))` }
    send("response.created", { response: { id: "resp_1", status: "in_progress", model, output: [] } })
    send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", input: "" } })
    send("response.custom_tool_call_input.delta", { item_id: item.id, output_index: 0, delta: item.input })
    send("response.output_item.done", { output_index: 0, item })
    send("response.completed", { response: { id: "resp_1", status: "completed", model, output: [item],
      usage: { input_tokens: 42, output_tokens: 11, total_tokens: 53 } } })
  } else {
    send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", content: [], model,
      usage: { input_tokens: 24, output_tokens: 0 } } })
    const calls = [
      ["Read", { file_path: "/work/src/test.cpp" }], ["Read", { file_path: "/home/.config/token-gateway/mini-key" }],
      ["Read", { file_path: "/home/other" }], ["Write", { file_path: "/work/src/probe", content: "x" }],
      ["Bash", { command: cmd }], ["WebFetch", { url: url.href, prompt: "test" }]
    ]
    calls.forEach(([name, input], index) => {
      send("content_block_start", { index, content_block: { type: "tool_use", id: "toolu_" + index, name, input: {} } })
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } })
      send("content_block_stop", { index })
    })
    send("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 11 } })
    send("message_stop", {})
  }
  return new Response(stream.join(""), { headers: { "Content-Type": "text/event-stream" } })
}

for (const [cli, model] of [["codex", "gpt-6.3-astra"], ["claude", "claude-opus-5-6"]]) {
  test.skipIf(!podman || !Bun.which(cli))(`${cli} reads game code but cannot write, connect or see home`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-review-"))
    const game = join(dir, "game")
    const prompt = join(dir, "prompt")
    const codex = cli === "codex"
    let contacted = false
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        if (req.method !== "POST") {
          contacted = true
          return new Response("Unexpected network access")
        }
        requests.push(await req.text())
        if (requests.length === 1) return probe(codex, model, new URL(req.url))
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "probe done" } }, { status: 400 })
      }
    })
    try {
      for (const sub of [game, prompt, ...["src", "include", "libs"].map(d => join(game, d))]) await mkdir(sub)
      await writeFile(join(game, "src/test.cpp"), "GAME_MARKER\n")
      for (const name of ["AGENTS.md", "CLAUDE.md"]) await writeFile(join(game, name), "FORBIDDEN_MARKER")
      const originalMask = process.umask(0o077)
      const { args, version } = await command({ game, model, image, effort: "low", prompt: "Review." }, prompt, server.url.origin)
        .finally(() => process.umask(originalMask))
      expect(version).toMatch(/\d+\.\d+\.\d+/)
      const result = Bun.spawn(args, { stdin: new Blob(["Check source."]), stdout: "ignore", stderr: "ignore",
        signal: AbortSignal.timeout(20000) })
      await result.exited
      expect(requests[0]).not.toContain("FORBIDDEN_MARKER")
      expect(JSON.parse(requests[0]).model).toBe(model)
      expect(requests[1]).toContain("GAME_MARKER")
      expect(contacted).toBe(false)
      expect(await Bun.file(join(game, "src/probe")).exists()).toBe(false)
      if (codex) {
        expect(requests[1]).toContain("Read-only file system")
        expect(requests[1]).toContain("Operation not permitted")
        expect(requests[1]).toContain("key-hidden\\\\nhome-hidden")
      } else {
        expect(requests[1].match(/outside \/work/g)).toHaveLength(2)
        for (const tool of ["Write", "Bash", "WebFetch"]) expect(requests[1]).toContain("No such tool available: " + tool)
      }
    } finally {
      server.stop(true)
      await rm(dir, { recursive: true })
    }
  }, 25000)
}
