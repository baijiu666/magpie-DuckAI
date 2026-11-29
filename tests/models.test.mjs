import assert from "node:assert/strict"
import { test } from "node:test"
import {
  BASE,
  CONTEXT_TOKENS,
  IMAGE_MODEL_ID,
  IMAGE_MODEL_NAME,
  MODELS,
  OUTPUT_TOKENS,
  PROVIDER,
  SDK,
} from "../src/context.mjs"
import { CODES } from "../src/errors.mjs"
import {
  IMAGE_DEFINITION,
  allChatModelIds,
  allModelIds,
  isImageOnly,
  modelEntry,
  modelSupportsImage,
  normaliseModelId,
  providerModelTable,
  resolveModel,
  staticModelTable,
} from "../src/models.mjs"
import { chatCall, mount } from "./helpers.mjs"

const DOCUMENTED_CHAT_IDS = [
  "gpt-6-luna",
  "gpt-5.4-mini",
  "claude-haiku-5-5",
  "mistral-small-2603",
  "tinfoil/gpt-oss-120b",
  "tinfoil/gemma4-31b",
]

const DOCUMENTED_REASONING_IDS = [
  "gpt-6-luna",
  "gpt-5.4-mini",
  "claude-haiku-5-5",
  "tinfoil/gpt-oss-120b",
  "tinfoil/gemma4-31b",
]

const imageIds = () => Object.keys(providerModelTable()).filter((id) => /image/i.test(id))

test("both model tables are non-empty and identical", () => {
  const staticTable = staticModelTable()
  const providerTable = providerModelTable()
  assert.ok(Object.keys(staticTable).length > 0, "config.models must not be empty")
  assert.deepEqual(Object.keys(providerTable).sort(), Object.keys(staticTable).sort())
  assert.deepEqual(providerTable, staticTable)
})

test("the provider table covers exactly the runtime model ids, with no duplicates", () => {
  const ids = Object.keys(providerModelTable())
  assert.deepEqual(ids.slice().sort(), allModelIds().slice().sort())
  assert.equal(new Set(ids).size, ids.length, "ids must be unique")
})

test("every documented anonymous chat model is present and resolvable", () => {
  const chatIds = allChatModelIds()
  const table = providerModelTable()
  for (const id of DOCUMENTED_CHAT_IDS) {
    assert.ok(chatIds.includes(id), `${id} must be a chat model`)
    assert.ok(table[id], `${id} must appear in the provider table`)
    const model = resolveModel(id)
    assert.ok(model, `${id} must resolve`)
    assert.equal(isImageOnly(model), false)
  }
})

test("the image-generation model is a runtime id that is kept out of the chat surface", () => {
  assert.equal(resolveModel(IMAGE_MODEL_ID)?.id, IMAGE_MODEL_ID)
  assert.equal(isImageOnly(resolveModel(IMAGE_MODEL_ID)), true)
  assert.equal(allChatModelIds().includes(IMAGE_MODEL_ID), false, "the image id must not be a chat model")
  assert.ok(allModelIds().includes(IMAGE_MODEL_ID), "the image id must still be a runtime model id")
  assert.equal(IMAGE_DEFINITION.name, IMAGE_MODEL_NAME)
})

test("resolveModel: bare id, provider prefixes, whitespace, unknown ids", () => {
  assert.equal(resolveModel("gpt-6-luna")?.id, "gpt-6-luna")
  assert.equal(resolveModel("duckai/gpt-6-luna")?.id, "gpt-6-luna")
  assert.equal(resolveModel("duck.ai/gpt-6-luna")?.id, "gpt-6-luna")
  assert.equal(resolveModel("  tinfoil/gemma4-31b  ")?.id, "tinfoil/gemma4-31b")
  assert.equal(resolveModel(`duckai/${IMAGE_MODEL_ID}`)?.id, IMAGE_MODEL_ID)
  assert.equal(resolveModel("gpt-9-imaginary"), null)
  assert.equal(resolveModel(""), null)
  assert.equal(resolveModel("   "), null)
  assert.equal(resolveModel(null), null)
  assert.equal(resolveModel(undefined), null)
})

test("normaliseModelId strips only the provider prefixes and the surrounding space", () => {
  assert.equal(normaliseModelId(" duckai/x "), "x")
  assert.equal(normaliseModelId("DUCKAI/x"), "x")
  assert.equal(normaliseModelId("duck.ai/x"), "x")
  assert.equal(normaliseModelId("other/x"), "other/x")
  assert.equal(normaliseModelId(""), "")
})

test("chat entries: honest capabilities, explicit limits, free, no tools", () => {
  const table = providerModelTable()
  for (const id of allChatModelIds()) {
    const entry = table[id]
    assert.equal(entry.id, id)
    assert.equal(entry.free, true, `${id} is free`)
    assert.equal(entry.status, "active")
    assert.equal(entry.api.npm, SDK, `${id} npm`)
    assert.equal(entry.api.url, BASE, `${id} api url`)
    assert.equal(entry.toolcall, false, `${id} top-level toolcall`)
    assert.equal(entry.tool_call, false, `${id} top-level tool_call`)
    assert.equal(entry.capabilities.toolcall, false, `${id} capabilities.toolcall`)
    assert.equal(entry.capabilities.input.image, false, `${id} must not claim image input`)
    assert.equal(entry.capabilities.attachment, entry.capabilities.input.image, `${id} attachment mirrors input.image`)
    assert.equal(entry.attachment, entry.capabilities.input.image)
    assert.deepEqual(entry.modalities.input, ["text"], `${id} only text in`)
    assert.deepEqual(entry.modalities.output, ["text"], `${id} only text out`)
    assert.equal(entry.limit.context, CONTEXT_TOKENS, `${id} limit.context must be explicit`)
    assert.equal(entry.limit.output, OUTPUT_TOKENS, `${id} limit.output must be explicit`)
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof entry.capabilities.input[key], "boolean", `${id} input.${key} must be a boolean`)
    }
    assert.equal(entry.capabilities.output.text, true, `${id} answers text`)
    assert.equal(entry.capabilities.output.image, undefined, `${id} chat models do not output images`)
    assert.deepEqual(entry.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } })
  }
})

test("reasoning capability matches the catalogue grant, model by model", () => {
  const table = providerModelTable()
  for (const id of DOCUMENTED_CHAT_IDS) {
    const expected = DOCUMENTED_REASONING_IDS.includes(id)
    assert.equal(table[id].reasoning, expected, `${id} top-level reasoning`)
    assert.equal(table[id].capabilities.reasoning, expected, `${id} capabilities.reasoning`)
  }
  for (const id of allChatModelIds()) {
    if (!DOCUMENTED_REASONING_IDS.includes(id)) {
      assert.equal(table[id].reasoning, false, `${id} must not claim reasoning`)
    }
  }
})

test("modelSupportsImage is false for every model because the relay cannot upload", () => {
  for (const definition of [...MODELS, IMAGE_DEFINITION]) {
    assert.equal(modelSupportsImage(definition), false, `${definition.id}: no upload channel exists`)
  }
})

test("image entries declare image output and no text output", () => {
  const table = providerModelTable()
  const ids = imageIds()
  assert.ok(ids.length > 0, "the provider table must carry the image entry")
  for (const id of ids) {
    const entry = table[id]
    assert.deepEqual(entry.modalities.output, ["image"])
    assert.equal(entry.capabilities.output.text, false)
    assert.equal(entry.capabilities.output.image, true)
    assert.equal(entry.capabilities.input.image, false, "a generation model must not claim image input")
    assert.equal(entry.capabilities.attachment, false)
    assert.equal(entry.toolcall, false)
    assert.ok(Number.isFinite(entry.limit.context))
  }
})

test("modelEntry keeps the two tables in sync for every definition", () => {
  for (const id of allModelIds()) {
    const entry = modelEntry(resolveModel(id))
    assert.equal(entry.id, id)
    assert.deepEqual(entry, providerModelTable()[id])
  }
})

test("an unknown model answers 404 before any upstream call", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    const response = await chatCall(loader, {
      model: "duckai/not-a-model",
      messages: [{ role: "user", content: "hi" }],
    })
    assert.equal(response.status, 404)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.modelNotFound)
    assert.equal(payload.error.status, 404)
    assert.match(payload.error.message, /可选/)
    assert.equal(response.headers.get("x-magpie-sign-in"), null)
    assert.equal(upstream.requests.length, 0, "no upstream call may happen for an unknown model")
  } finally {
    await upstream.close()
  }
})

test("an image model sent to the chat endpoint answers 400 and points at the image endpoint", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    const response = await chatCall(loader, {
      model: `duckai/${IMAGE_MODEL_ID}`,
      messages: [{ role: "user", content: "画一只鸭子" }],
    })
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.invalidRequest)
    assert.match(payload.error.message, /\/v1\/images\/generations/)
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("an empty message list answers 400 before any upstream call", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    for (const messages of [[], [{}], [{ role: "user", content: "" }]]) {
      const response = await chatCall(loader, { model: "gpt-6-luna", messages })
      assert.equal(response.status, 400, JSON.stringify(messages))
      assert.equal((await response.json()).error.code, CODES.invalidRequest)
    }
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("an unsupported endpoint answers 501, never 404", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    for (const [url, method] of [
      ["http://127.0.0.1/v1/embeddings", "POST"],
      ["http://127.0.0.1/chat/completions", "GET"],
      ["http://127.0.0.1/v1/responses", "POST"],
    ]) {
      const response = await loader.fetch(url, { method, body: method === "POST" ? "{}" : undefined })
      assert.equal(response.status, 501, `${method} ${url}`)
      assert.equal((await response.json()).error.code, CODES.notImplemented)
    }
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("a broken request body answers 400", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    const response = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, CODES.invalidRequest)
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("GET /models answers the local table and never calls upstream", async () => {
  const { upstream, loader } = await mount(() => {})
  try {
    const response = await loader.fetch("http://127.0.0.1/v1/models", { method: "GET" })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.object, "list")
    assert.deepEqual(payload.data.map((entry) => entry.id).sort(), allModelIds().slice().sort())
    for (const entry of payload.data) {
      assert.equal(entry.object, "model")
      assert.equal(entry.owned_by, PROVIDER)
      assert.ok(entry.name)
      assert.equal(entry.created, 0)
    }
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("config declares the provider with the full model table and the SDK", async () => {
  const { upstream, plugin } = await mount(() => {})
  try {
    const cfg = {}
    await plugin.config(cfg)
    const provider = cfg.provider[PROVIDER]
    assert.ok(provider, "config must declare the provider")
    assert.equal(provider.npm, SDK)
    assert.equal(provider.api, BASE)
    assert.equal(provider.searches, false)
    assert.deepEqual(Object.keys(provider.models).sort(), allModelIds().slice().sort())
  } finally {
    await upstream.close()
  }
})
