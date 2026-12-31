import { mkdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { newHome } from "./agent-home"
import { backoff, emptyUsage, forward, gateway, type Reply, type Retry, type Upstream } from "./gateway"
import { mcp, type AgentHost, type Tool } from "./mcp"
import type { ModelConfig } from "./model"
import type { Script } from "./fake"

type Agent = ModelConfig & { prompt: string; schema?: string; script?: Script; send?: Upstream }
type Turn = {
  tools: Tool[]
  retry: Retry
  reply?: (message: Reply) => void
  execute?: (tool: Tool, args: unknown, signal: AbortSignal) => Promise<string>
  stopAtContext?: boolean
  maxCalls?: number
}

// Astra's bundled catalog selects a JavaScript host, even with code_mode=false.
// Select direct MCP calls and explicitly give this model no host shell.
function catalog({ model, thinking, prompt, contextWindow }: Agent) {
  return { models: [{
    slug: model, display_name: model, description: model, supported_in_api: true, priority: 1, visibility: "list",
    shell_type: "disabled", tool_mode: "direct", base_instructions: prompt, default_reasoning_summary: "none",
    supported_reasoning_levels: [{ effort: thinking, description: thinking }], support_verbosity: false,
    service_tiers: [{ id: "priority", name: "Fast", description: "Fast" }],
    truncation_policy: { mode: "tokens", limit: 10000 }, context_window: Math.max(272000, contextWindow),
    experimental_supported_tools: [], input_modalities: ["text"]
  }] }
}

const off = ["apps", "plugins", "hooks", "host_skills_read", "in_app_browser", "multi_agent_v2", "memories",
  "view_image", "image_generation", "shell_tool", "unified_exec", "code_mode", "code_mode_host", "goals",
  "tool_suggest", "sleep_tool", "incremental_tools", "incremental_exec_tools", "deferred_tool_world_state"]

// Put loopback capabilities in private config, never in argv. The child gets
// neither the engine's environment nor a credential for Token Gateway.
async function command(agent: Agent, home: string, url: string, session: string | undefined) {
  const { model, thinking, schema, script } = agent
  const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" }
  if (script) {
    await writeFile(join(home, "script.json"), JSON.stringify({ script, url }))
    return { env, cmd: [process.execPath, join(import.meta.dir, "fake-cli.ts"), ...(session ? ["resume", session] : [])] }
  }
  if (model.startsWith("gpt-")) {
    const config = [
      'model_catalog_json=' + JSON.stringify(join(home, "catalog.json")),
      'model_instructions_file=' + JSON.stringify(join(home, "system")),
      'model_provider="gate"',
      `model_providers.gate={name="Gateway",base_url="${url}/backend-api/codex",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
      `mcp_servers.engine={url="${url}/mcp",required=true,default_tools_approval_mode="approve",tool_timeout_sec=3600}`,
      'sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"', 'service_tier="fast"',
      "project_doc_max_bytes=0", "skills.bundled.enabled=false", "analytics.enabled=false", "agents.enabled=false",
      "features.fast_mode=true", ...off.map(name => "features." + name + "=false")
    ]
    await writeFile(join(home, "config.toml"), config.join("\n"))
    return { env: { ...env, CODEX_HOME: home }, cmd: [
      binary("codex"), "exec", "--json", "--skip-git-repo-check", "--ignore-rules", ...(!session ? ["--no-read-memories", "--no-subagents"] : []),
      "--model", model, "--effort", thinking, ...(schema ? ["--output-schema", join(home, "schema")] : []),
      ...(session ? ["resume", session] : []), "-"
    ] }
  }
  await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: { engine: { type: "http", url: url + "/mcp" } } }))
  return {
    env: { ...env, ANTHROPIC_API_KEY: "local", ANTHROPIC_BASE_URL: url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false", MCP_TOOL_TIMEOUT: "3600000" },
    cmd: [binary("claude"), "-p", "--bare", "--restricted", "--model", model, "--effort", thinking, "--tools", "",
      "--allowedTools", "mcp__engine", "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", join(home, "mcp.json"),
      "--disable-slash-commands", "--setting-sources", "", "--system-prompt-file", join(home, "system"),
      "--output-format", "stream-json", "--verbose", ...(session ? ["--resume", session] : [])]
  }
}

function binary(name: string) {
  return Bun.which(name) ?? join(homedir(), ".local/bin", name)
}

// setpriv execs the CLI in place. Check the parent after installing the
// death signal to cover the race where the engine died before setpriv ran.
function owned(cmd: string[]) {
  return process.platform === "linux" ? [
    "/usr/bin/setpriv", "--pdeathsig", "KILL", "--", "/bin/sh", "-c",
    'test "$PPID" = "$0" || exit 1; exec "$@"', String(process.pid), ...cmd
  ] : cmd
}

export async function version(model: string) {
  const proc = Bun.spawn(owned([binary(model.startsWith("gpt-") ? "codex" : "claude"), "--version"]), {
    env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "ignore"
  })
  if (await proc.exited) throw new Error("Invalid request: unavailable CLI")
  return (await new Response(proc.stdout).text()).trim()
}

export async function conversation(host: AgentHost["Service"], agent: Agent) {
  const send = agent.send ?? (agent.script ? undefined : await gateway())
  const home = await newHome()
  const cwd = join(home, "empty")
  const close = () => rm(home, { recursive: true, force: true })
  try {
    await mkdir(cwd)
    await writeFile(join(home, "system"), agent.prompt)
    if (agent.schema) await writeFile(join(home, "schema"), agent.schema)
    if (agent.model.startsWith("gpt-")) await writeFile(join(home, "catalog.json"), JSON.stringify(catalog(agent)))
  } catch (e) {
    await close()
    throw e
  }
  let session: string | undefined
  async function turn(text: string, options: Turn, signal: AbortSignal) {
    const { tools, retry } = options
    const usage = emptyUsage()
    let calls = 0, full = false
    function reply(message: Reply) {
      const u = message.usage
      calls++
      usage.input += u.input
      usage.output += u.output
      usage.cacheRead += u.cacheRead
      usage.cacheWrite += u.cacheWrite
      full = !!options.stopAtContext && u.input + u.cacheRead + u.cacheWrite + u.output >= agent.contextWindow * 0.75
      options.reply?.(message)
    }
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted()
      const control = new AbortController()
      const active = AbortSignal.any([signal, control.signal])
      const rpc = mcp(tools, (tool, args) => {
        active.throwIfAborted()
        return options.execute ? options.execute(tool, args, active) : tool.execute(args, active)
      })
      const route = host.register(async (req, path) => {
        if (path === "/mcp") return rpc.fetch(req)
        if (!send || path !== (agent.model.startsWith("gpt-") ? "/backend-api/codex/responses" : "/v1/messages"))
          return new Response(null, { status: 404 })
        if (full || calls >= (options.maxCalls ?? Infinity)) return new Response(null, { status: 400 })
        return forward({ ...agent, names: tools.map(t => t.name), send, retry, reply }, req, AbortSignal.any([active, req.signal]))
      })
      let killed = false, transient = false, completed = false, answer = ""
      try {
        const { cmd, env } = await command(agent, home, route.url, session)
        active.throwIfAborted()
        const child = Bun.spawn(owned(cmd), { cwd, env, detached: true, stdin: new Blob([text]), stdout: "pipe", stderr: "ignore" })
        const kill = () => {
          try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
        }
        active.addEventListener("abort", kill, { once: true })
        try {
          let rest = ""
          for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
            const lines = (rest + chunk).split("\n")
            rest = lines.pop()!
            for (const line of lines) {
              if (!line.trim()) continue
              const e = JSON.parse(line)
              const id = e.type === "thread.started" ? e.thread_id : e.subtype === "init" ? e.session_id : undefined
              if (id) {
                if (session && id !== session) throw new Error("Invalid request: CLI changed conversation")
                session = id
              }
              if (e.type === "item.completed" && e.item.type === "agent_message") answer = e.item.text
              if (e.type === "turn.completed") completed = true
              if (e.type === "result" && !e.is_error && e.subtype === "success") {
                answer = e.result ?? ""
                completed = true
              }
              if (agent.script && e.type === "script.reply") reply(e.message)
              if (e.type === "turn.failed" || e.is_error)
                transient = /429|stream (closed|disconnected)|502|503|504|connection reset/i.test(e.error?.message ?? e.result)
            }
          }
        } catch (error) {
          kill()
          throw error
        } finally {
          await child.exited
          active.removeEventListener("abort", kill)
        }
        signal.throwIfAborted()
        killed = child.signalCode !== null
        if (session && (full || (completed && child.exitCode === 0))) return { text: answer, usage, calls, full, session }
        if ((!killed && !transient) || (killed && attempt > 1))
          throw new Error("Invalid request: CLI turn failed")
      } finally {
        route.close()
        control.abort()
        await rpc.drain()
      }
      await backoff(attempt, signal, retry)
      if (session) text = "Continue where the interruption stopped you."
    }
  }
  return { turn, close }
}
