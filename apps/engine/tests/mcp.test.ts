import { expect, test } from "bun:test"
import { Type } from "typebox"
import { inspectionTools, listen, mcp, type Tool } from "../mcp"

test("job paths isolate capabilities and serialize concurrent calls", async () => {
  const host = listen()
  const log: string[] = []
  const tools: Tool[] = ["read", "bash", "save_lesson", "new_tool"].map(name => ({
    name, description: name, inputSchema: Type.Object({}), execute: async () => name
  }))
  const worker = mcp(tools, async t => {
    log.push("start " + t.name)
    await Bun.sleep(30)
    log.push("end " + t.name)
    return t.name
  })
  const reviewer = mcp(inspectionTools(tools), async t => t.name)
  const a = host.register(worker.fetch), b = host.register(reviewer.fetch)
  const send = (url: string, name: string, headers = {}) => fetch(url + "/mcp", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name } })
  })
  try {
    expect((await send(a.url, "read", { origin: "https://example.invalid" })).status).toBe(404)
    await Promise.all([send(a.url, "read"), send(a.url, "bash")])
    // Either request can reach the server first. The calls must not overlap.
    expect([
      ["start read", "end read", "start bash", "end bash"],
      ["start bash", "end bash", "start read", "end read"]
    ]).toContainEqual(log)
    for (const name of ["bash", "save_lesson", "new_tool"])
      expect((await (await send(b.url, name)).json()).result.isError).toBe(true)
    a.close()
    expect((await send(a.url, "read")).status).toBe(404)
    expect((await (await send(b.url, "read")).json()).result.content[0].text).toBe("read")
  } finally {
    await host.close()
  }
})
