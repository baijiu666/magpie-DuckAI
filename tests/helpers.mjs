import http from "node:http"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const { DuckAiPlugin } = await import("../index.mjs")
const { forgetChallenge, forgetFeVersion } = await import("../src/upstream.mjs")

export const CHALLENGE_DIR =
  process.env.MAGPIE_DUCKAI_CHALLENGE_DIR || "D:/AI/magpie/_research/duckai/capture/challenges"

export async function startUpstream(handler) {
  const requests = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    let pathname = request.url
    try {
      pathname = new URL(request.url, "http://127.0.0.1").pathname
    } catch {
      pathname = request.url
    }
    const record = { method: request.method, path: pathname, headers: request.headers, body }
    record.json = () => JSON.parse(body)
    requests.push(record)
    try {
      await handler(request, response, body, pathname)
    } catch (error) {
      response.statusCode = 500
      response.end(`handler error: ${error?.message ?? error}`)
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    paths: () => requests.map((request) => request.path),
    countOf: (pathname) => requests.filter((request) => request.path === pathname).length,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

export function sse(value) {
  return `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`
}

export async function collectSSE(response) {
  const text = await response.text()
  const frames = []
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((item) => item.startsWith("data:"))
    if (!line) continue
    const data = line.slice(5).trim()
    if (!data) continue
    let json = null
    if (data !== "[DONE]") {
      try {
        json = JSON.parse(data)
      } catch {
        json = null
      }
    }
    frames.push({ data, json })
  }
  return { text, frames }
}

export function textOfSSE(frames) {
  return frames
    .map((frame) =>
      typeof frame.json?.choices?.[0]?.delta?.content === "string" ? frame.json.choices[0].delta.content : "",
    )
    .join("")
}

export function finishReasonsOf(frames) {
  return frames.map((frame) => frame.json?.choices?.[0]?.finish_reason ?? null).filter(Boolean)
}

export function challengePayloadOf(header) {
  return JSON.parse(Buffer.from(String(header), "base64").toString("utf8"))
}

export const SYNTHETIC_CHALLENGE_SOURCE = `(() => {
  const probe = document.createElement("div")
  probe.innerHTML = "<br><div></br><br></div"
  const shape = String(2124 + probe.innerHTML.length * probe.querySelectorAll("*").length)
  const frame = document.createElement("iframe")
  frame.srcdoc = "probe"
  const frameText = String(frame.contentWindow && frame.contentWindow.document.body.textContent)
  document.body.appendChild(probe)
  document.body.removeChild(probe)
  return {
    server_hashes: ["server-hash-one", "server-hash-two", "server-hash-three"],
    client_hashes: [navigator.userAgent, "client-hash-two", "client-hash-three"],
    signals: [{ probe: shape, frame: frameText }],
    meta: { v: "1", challenge_id: "synthetic-challenge-id", timestamp: 1700000000, debug: false },
  }
})()`

export const BROKEN_CHALLENGE_SOURCE = `(() => {
  throw new Error("challenge blew up")
})()`

export function capturedChallenges() {
  if (!existsSync(CHALLENGE_DIR)) return []
  return readdirSync(CHALLENGE_DIR)
    .filter((name) => name.endsWith(".js") && !name.includes(".deob."))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(CHALLENGE_DIR, name), "utf8") }))
}

export function challengeHeaderValue(source) {
  return Buffer.from(String(source), "utf8").toString("base64")
}

export function catalogueEntry(id, overrides = {}) {
  return {
    id,
    provider: "openai",
    name: id,
    supportsImageUpload: true,
    supportedFileTypes: ["application/pdf"],
    supportedReasoningEffort: ["none", "low"],
    entityHasAccess: true,
    ...overrides,
  }
}

export function catalogueBody(entries) {
  return JSON.stringify({
    models: entries,
    newChatDefault: { modelId: entries[0]?.id ?? "", reasoningEffort: "none" },
  })
}

export async function mount(handler, { factory = {}, input = {} } = {}) {
  forgetChallenge()
  forgetFeVersion()
  const upstream = await startUpstream(handler)
  const options = {
    apiBase: upstream.url,
    chatBase: upstream.url,
    siteBase: upstream.url,
    fetch,
    minGapMs: 0,
    penaltyBaseMs: 0,
    penaltyCapMs: 0,
    clientRejectedFloorMs: 0,
    ...factory,
  }
  const plugin = await DuckAiPlugin(input, options)
  const loader = await plugin.auth.loader(async () => ({ access: "anonymous" }))
  return { upstream, plugin, loader, options }
}

export function chatCall(loader, payload, { headers = {}, url = "http://127.0.0.1/v1/chat/completions" } = {}) {
  return loader.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  })
}

export function jsonReply(response, status, payload, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers })
  response.end(JSON.stringify(payload))
}
