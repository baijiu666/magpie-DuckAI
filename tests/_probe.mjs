import http from "node:http"
import fs from "node:fs"
import path from "node:path"

const { DuckAiPlugin, _internal } = await import("../index.mjs")
const upstreamModule = await import("../src/upstream.mjs")

const DIR = "D:/AI/magpie/_research/duckai/capture/challenges"

async function shapeOf(source, label) {
  const started = Date.now()
  const built = await upstreamModule.buildChallengeHeader({ source })
  const payload = JSON.parse(Buffer.from(built.header, "base64").toString("utf8"))
  console.log(
    label,
    JSON.stringify({
      keys: Object.keys(payload),
      server: payload.server_hashes?.length,
      client: payload.client_hashes?.length,
      metas: Object.keys(payload.meta ?? {}),
      challengeId: payload.meta?.challenge_id,
      origin: payload.meta?.origin,
      duration: payload.meta?.duration,
      signals: Array.isArray(payload.signals) ? payload.signals.length : typeof payload.signals,
      ms: Date.now() - started,
    }),
  )
  return payload
}

for (const name of ["challenge-01.js", "challenge-02.js", "challenge-03.js"]) {
  const source = fs.readFileSync(path.join(DIR, name), "utf8")
  await shapeOf(source, name)
}

const catalogue = JSON.stringify({
  models: _internal.allModelIds().map((id) => ({
    id,
    provider: "openai",
    name: id,
    supportsImageUpload: true,
    supportedFileTypes: [],
    supportedReasoningEffort: ["none", "low"],
    entityHasAccess: true,
  })),
})

const requests = []
const challengeSource = fs.readFileSync(path.join(DIR, "challenge-01.js"), "utf8")
const challengeValue = Buffer.from(challengeSource, "utf8").toString("base64")
const server = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  requests.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") })
  if (request.url === "/duckchat/v1/status") {
    response.writeHead(200, { "content-type": "application/json", "x-vqd-hash-1": challengeValue })
    response.end("{}")
    return
  }
  if (request.url === "/duckchat/v1/models") {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(catalogue)
    return
  }
  if (request.url === "/duckchat/v1/chat") {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(`data: ${JSON.stringify({ action: "success", role: "assistant", message: "嗨" })}\n\n`)
    response.write("data: [DONE]\n\n")
    response.end()
    return
  }
  response.writeHead(404)
  response.end()
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const base = `http://127.0.0.1:${server.address().port}`

const plugin = await DuckAiPlugin(
  {},
  { apiBase: base, chatBase: base, minGapMs: 0, penaltyBaseMs: 0, penaltyCapMs: 0, clientRejectedFloorMs: 0 },
)
const loader = await plugin.auth.loader(async () => ({}))
const streamed = await loader.fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  body: JSON.stringify({ model: "duckai/gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
})
console.log("status", streamed.status)
console.log("body", JSON.stringify(await streamed.text()))
console.log("routes", requests.map((r) => r.url).join(","))
const chat = requests.find((r) => r.url === "/duckchat/v1/chat")
console.log("chat headers", Object.keys(chat.headers).filter((k) => k.startsWith("x-")).join(","))
const decoded = JSON.parse(Buffer.from(chat.headers["x-vqd-hash-1"], "base64").toString("utf8"))
console.log("sent challenge", JSON.stringify({ server: decoded.server_hashes.length, client: decoded.client_hashes.length, origin: decoded.meta?.origin, cid: decoded.meta?.challenge_id }))
console.log("allModelIds", _internal.allModelIds().join(","))
server.close()
