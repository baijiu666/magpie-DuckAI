#!/usr/bin/env node
import { DuckAiPlugin } from "../index.mjs"

const prompt = process.argv[2] || "画一只戴墨镜的鸭子，扁平插画风格"
const model = process.argv[3] || "duckai/gpt-image-2-5"

const proxy =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy ||
  process.env.ALL_PROXY ||
  ""

console.log(`model: ${model}`)
console.log(`prompt: ${prompt}`)
console.log(`proxy: ${proxy || "(none)"}`)

const plugin = await DuckAiPlugin({}, { minGapMs: 0 })
const loader = await plugin.auth.loader(async () => ({}))
const startedAt = Date.now()

const response = await loader.fetch("http://127.0.0.1/v1/images/generations", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, prompt, n: 1 }),
})

console.log(`status: ${response.status}`)
const text = await response.text()
if (!response.ok) {
  console.log(`error body: ${text.slice(0, 1200)}`)
  process.exit(1)
}

const payload = JSON.parse(text)
const first = payload.data?.[0]
const base64 = first?.b64_json ?? ""
console.log(`created: ${payload.created}`)
console.log(`images: ${payload.data?.length ?? 0}`)
console.log(`mime_type: ${first?.mime_type ?? ""}`)
console.log(`size: ${first?.size ?? ""}`)
console.log(`revised_prompt: ${first?.revised_prompt ?? ""}`)
console.log(`base64 length: ${base64.length}`)
console.log(`base64 head: ${base64.slice(0, 48)}`)
console.log(`elapsed ms: ${Date.now() - startedAt}`)
process.exit(base64 ? 0 : 1)
