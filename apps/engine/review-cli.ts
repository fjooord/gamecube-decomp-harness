import { realpath, chmod, lstat, mkdtemp, writeFile, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { retryable } from "./model"
import type { Reviewer } from "./review"

const schema = JSON.stringify({
  type: "object", additionalProperties: false, required: ["verdict", "lines", "why"],
  properties: {
    verdict: { type: "string", enum: ["natural", "nudge", "unsure"] },
    lines: { type: "array", items: { type: "string" } }, why: { type: "string" }
  }
})

type Options = { model: string; effort: "low" | "medium"; image: string; game: string; prompt: string; once?: boolean }

// The CLI gets an empty home and just the three source directories. Even the CLI process
// has no gateway credential. Only its bounded model requests pass through the host.
export async function command(options: Options, folder: string, url: string) {
  const { model, effort, image, game, prompt, once } = options
  const codex = model.startsWith("gpt-")
  const cli = codex ? "codex" : "claude"
  const binary = await realpath(Bun.which(cli) ?? join(homedir(), ".local/bin", cli))
  const version = Bun.spawn([binary, "--version"], { env: { PATH: "/usr/bin:/bin", HOME: folder }, stdout: "pipe", stderr: "ignore" })
  if (await version.exited) throw new Error("Invalid request: unavailable reviewer CLI")
  const name = "gc-review-" + crypto.randomUUID()
  const args = ["podman", "run", "--rm", "--name", name, "--pull=never", "--timeout=100", "--http-proxy=false",
    "--read-only", "--user=1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--network=host",
    "--cpus=1", "--memory=2g", "--tmpfs=/home:rw,mode=1777,size=64m", "--tmpfs=/tmp:rw,exec,size=128m",
    "-e", "HOME=/home", "-e", "SHELL=/bin/bash", "-v", binary + ":/usr/local/bin/" + cli + ":ro",
    "-v", folder + ":/prompt:ro", "-w", "/work", "-i", "--entrypoint=/usr/local/bin/" + cli]
  for (const dir of ["src", "include", "libs"]) {
    const root = join(game, dir)
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid request: expected a game directory")
    args.push("-v", root + ":/work/" + dir + ":ro")
  }
  // The engine has umask 077. Only these two public instructions cross the UID boundary.
  await chmod(folder, 0o755)
  await writeFile(join(folder, "system"), prompt)
  await chmod(join(folder, "system"), 0o644)
  if (codex) {
    await writeFile(join(folder, "schema"), schema)
    await chmod(join(folder, "schema"), 0o644)
    for (const tool of ["codex-code-mode-host", "codex-exec-server"])
      args.push("-v", join(dirname(binary), tool) + ":/usr/local/bin/" + tool + ":ro")
    args.push("-v", join(dirname(binary), "../codex-resources/bwrap") + ":/usr/bin/bwrap:ro",
      image, "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--no-read-memories",
      "--no-subagents", "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--disable", "host_skills_read",
      "--disable", "in_app_browser", "--enable", "fast_mode", "-c", 'service_tier="fast"', "--sandbox", "read-only",
      "--model", model, "--effort", effort, "--web-search", "disabled", "--skip-git-repo-check", "--output-schema", "/prompt/schema",
      "-c", 'model_instructions_file="/prompt/system"', "-c", 'model_provider="gate"',
      "-c", `model_providers.gate={name="Gateway",base_url="${url}/backend-api/codex",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
      "-c", 'shell_environment_policy.inherit="none"', "-c", 'shell_environment_policy.set={PATH="/usr/bin:/bin",HOME="/home"}',
      "-c", "project_doc_max_bytes=0", "-c", "skills.bundled.enabled=false", "-c", "analytics.enabled=false",
      "-c", 'approval_policy="never"', "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false",
      "-c", "features.memories=false", "-")
  } else {
    const tools = once ? "" : "Read,Grep,Glob"
    args.push("-e", "ANTHROPIC_API_KEY=local", "-e", "ANTHROPIC_BASE_URL=" + url, "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      image, "-p", "--bare", "--restricted", "--model", model, "--effort", effort, "--tools", tools, "--allowedTools", tools,
      "--permission-mode", "dontAsk", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
      "--setting-sources", "", "--max-turns", once ? "1" : "5", "--system-prompt-file", "/prompt/system",
      "--json-schema", schema, "--output-format", "json")
  }
  return { args, name, version: (await new Response(version.stdout).text()).trim() }
}

export const cliReviewer = (options: Options): Reviewer => async (input, signal) => {
  const { model } = options
  const key = (await Bun.file(join(homedir(), ".config/token-gateway/mini-key")).text()).trim()
  const folder = await mkdtemp(join(tmpdir(), "gc-review-"))
  const prefix = "/" + crypto.randomUUID()
  const codex = model.startsWith("gpt-")
  const path = codex ? "/backend-api/codex/responses" : "/v1/messages"
  let calls = 0
  const server = Bun.serve({
    development: false,
    hostname: "127.0.0.1", port: 0, idleTimeout: 90,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method !== "POST" || url.pathname !== prefix + path) return new Response(null, { status: 404 })
      const body = await req.text()
      if (++calls > 6 || JSON.parse(body).model !== model) return new Response(null, { status: 400 })
      const headers = new Headers(req.headers)
      for (const key of ["host", "connection", "content-length", "accept-encoding"]) headers.delete(key)
      headers.set(codex ? "authorization" : "x-api-key", codex ? "Bearer " + key : key)
      return fetch("http://100.104.171.122:8793" + path + url.search, {
        method: "POST", headers, body, signal, redirect: "error"
      }).catch(() => new Response(null, { status: 503 }))
    }
  })
  try {
    const { args, name, version } = await command(options, folder, `http://127.0.0.1:${server.port}${prefix}`)
    signal.throwIfAborted()
    const cli = Bun.spawn(args, { signal, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "ignore" })
    const [output, exit] = await Promise.all([new Response(cli.stdout).text(), cli.exited])
    if (signal.aborted) {
      await Bun.spawn(["podman", "rm", "-ft", "0", "--ignore", name], { stdout: "ignore", stderr: "ignore" }).exited
      signal.throwIfAborted()
    }
    if (exit && !output && !calls) throw new Error("Invalid request: cannot start reviewer CLI")
    const meta = { model, version, calls, effort: options.effort }
    if (codex) {
      const events = output.trim().split("\n").map(line => JSON.parse(line))
      const last = events.at(-1)
      if (calls > 6) throw new Error("Reviewer exceeded the turn limit")
      if (exit || last.type !== "turn.completed") throw new Error(retryable(last?.error?.message ?? "") ? "Reviewer unavailable" : "Bad request")
      const text = events.findLast(e => e.item?.type === "agent_message")?.item.text ?? ""
      const u = last.usage
      return { text, ...meta, usage: { input: u.input_tokens - (u.cached_input_tokens ?? 0), output: u.output_tokens,
        cacheRead: u.cached_input_tokens ?? 0, cacheWrite: u.cache_write_input_tokens ?? 0 } }
    }
    const { result, structured_output, is_error, usage } = JSON.parse(output)
    if (exit || is_error) throw new Error(retryable(String(result)) ? "Reviewer unavailable" : "Bad request")
    return { text: structured_output ? JSON.stringify(structured_output) : result, ...meta, usage: {
      input: usage.input_tokens, output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 } }
  } finally {
    server.stop(true)
    await rm(folder, { recursive: true })
  }
}
