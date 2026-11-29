#!/usr/bin/env node
import { DuckAiPlugin } from "../index.mjs"

const model = process.argv[2] || "duckai/gpt-6-luna"
const prompt = process.argv[3] || "用一句话介绍你自己"
const frameLimit = 8

const proxy =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy ||
  process.env.ALL_PROXY ||
  ""

console.log(`model: ${model}`)
console.log(`proxy: ${proxy || "(none)"}`)
console.log(`node proxy env switch: ${process.env.NODE_USE_ENV_PROXY || "(unset)"}`)

function preview(text, limit = 400) {
  const value = String(text ?? "")
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

const plugin = await DuckAiPlugin({}, { minGapMs: 0 })
const catalogue = await plugin.provider.models()
console.log(`model ids: ${Object.keys(catalogue).join(", ")}`)

const loader = await plugin.auth.loader(async () => ({}))
const startedAt = Date.now()
let response
try {
  response = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: prompt }],
    }),
  })
} catch (error) {
  console.error(`request threw: ${error?.message ?? error}`)
  process.exit(1)
}

console.log(`status: ${response.status}`)
console.log(`content-type: ${response.headers.get("content-type") ?? ""}`)

if (!response.ok) {
  const body = await response.text().catch(() => "")
  console.log(`error body: ${preview(body, 1200)}`)
  process.exit(1)
}

const reader = response.body.getReader()
const decoder = new TextDecoder()
let buffer = ""
let frames = 0
let answer = ""
let done = false
for (;;) {
  const { value, done: finished } = await reader.read()
  if (finished) break
  buffer += decoder.decode(value, { stream: true })
  let newline = buffer.indexOf("\n")
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf("\n")
    if (!line.startsWith("data: ")) continue
    const payload = line.slice(6)
    frames += 1
    if (frames <= frameLimit) console.log(`frame ${frames}: ${preview(payload, 220)}`)
    if (payload === "[DONE]") {
      done = true
      continue
    }
    try {
      const chunk = JSON.parse(payload)
      if (chunk.error) console.log(`error frame: ${preview(payload, 800)}`)
      const delta = chunk.choices?.[0]?.delta?.content
      if (typeof delta === "string") answer += delta
    } catch {
      continue
    }
  }
}
try {
  reader.releaseLock()
} catch {
  console.log("reader already released")
}

console.log(`frames: ${frames}`)
console.log(`done marker: ${done}`)
console.log(`elapsed ms: ${Date.now() - startedAt}`)
console.log(`answer: ${preview(answer, 2000)}`)
process.exit(done || frames > 0 ? 0 : 1)
