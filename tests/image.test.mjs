import assert from "node:assert/strict"
import { test } from "node:test"
import { IMAGE_MODEL_ID, IMAGE_TURN_MODEL, STATUS_PATH } from "../src/context.mjs"
import { CODES } from "../src/errors.mjs"
import {
  SYNTHETIC_CHALLENGE_SOURCE,
  challengeHeaderValue,
  collectSSE,
  jsonReply,
  mount,
  sse,
} from "./helpers.mjs"

const STATUS_HEADER = { "x-vqd-hash-1": challengeHeaderValue(SYNTHETIC_CHALLENGE_SOURCE) }

const imageUpstream = (chatHandler) => mount((request, response, body, pathname) => {
  if (pathname === STATUS_PATH) {
    response.writeHead(200, { "content-type": "application/json", ...STATUS_HEADER })
    response.end("{}")
    return
  }
  if (pathname === "/duckchat/v1/chat") {
    chatHandler(request, response, body)
    return
  }
  response.writeHead(404)
  response.end("no route")
})

function imageCall(loader, payload) {
  return loader.fetch("http://127.0.0.1/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
}

function streamImages(response, frames) {
  response.writeHead(200, { "content-type": "text/event-stream" })
  for (const frame of frames) response.write(sse(frame))
  response.end()
}

const imageFrame = (value) => ({ action: "success", ...value })

test("the image route asks for one image with the documented GenerateImage switch", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [
      imageFrame({ role: "generated-image", id: "img-1", result: "QUJD", width: 1024, height: 1024, format: "png" }),
      "[DONE]",
    ])
  })

  try {
    const response = await imageCall(loader, { prompt: "画一只鸭子" })
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /application\/json/)

    const payload = await response.json()
    assert.ok(Number.isFinite(payload.created))
    assert.equal(payload.data.length, 1)
    assert.equal(payload.data[0].b64_json, "QUJD")
    assert.equal(payload.data[0].mime_type, "image/png")
    assert.equal(payload.data[0].size, "1024x1024")
    assert.ok(payload.data[0].revised_prompt)

    const request = upstream.requests.find((entry) => entry.path === "/duckchat/v1/chat")
    const body = JSON.parse(request.body)
    assert.equal(body.model, IMAGE_TURN_MODEL, "the image turn is a chat turn on the text model")
    assert.equal(body.canUseTools, true)
    assert.equal(body.canDelegateImageGeneration, true)
    assert.deepEqual(body.metadata, { toolChoice: { GenerateImage: true } })
    assert.equal(body.reasoningEffort, "none")
    assert.equal(body.messages[0].role, "user")
    assert.equal(body.messages[0].content[0].text, "画一只鸭子")
  } finally {
    await upstream.close()
  }
})

test("partial and final image frames collapse to one image per id", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [
      imageFrame({ role: "partial-image", id: "img-1", result: "FIRST" }),
      imageFrame({ role: "partial-image", id: "img-1", result: "SECOND" }),
      imageFrame({ role: "generated-image", id: "img-1", result: "FINAL", width: 512, height: 512 }),
      "[DONE]",
    ])
  })
  try {
    const payload = await (await imageCall(loader, { prompt: "two passes" })).json()
    assert.equal(payload.data.length, 1, "one id is one image")
    assert.equal(payload.data[0].b64_json, "FINAL")
    assert.equal(payload.data[0].size, "512x512")
  } finally {
    await upstream.close()
  }
})

test("a ui-component image frame is accepted and its title becomes the revised prompt", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [
      imageFrame({
        role: "ui-component",
        name: "generate-image",
        data: { status: "success", b64Image: "Q0ND", format: "jpeg", width: 768, height: 768, imageTitle: "a duck" },
      }),
      "[DONE]",
    ])
  })
  try {
    const payload = await (await imageCall(loader, { prompt: "画鸭子" })).json()
    assert.equal(payload.data.length, 1)
    assert.equal(payload.data[0].b64_json, "Q0ND")
    assert.equal(payload.data[0].mime_type, "image/jpeg")
    assert.equal(payload.data[0].size, "768x768")
    assert.equal(payload.data[0].revised_prompt, "a duck")
  } finally {
    await upstream.close()
  }
})

test("image requests the channel cannot honour answer 400 before any upstream call", async () => {
  const { upstream, loader } = await imageUpstream(() => {})
  try {
    for (const payload of [
      {},
      { prompt: "   " },
      { prompt: "two please", n: 2 },
      { prompt: "zero", n: 0 },
      { prompt: "one and a half", n: 1.5 },
      { prompt: "wide", size: "1792x1024" },
      { prompt: "a url", response_format: "url" },
    ]) {
      const response = await imageCall(loader, payload)
      assert.equal(response.status, 400, JSON.stringify(payload))
      assert.equal((await response.json()).error.code, CODES.invalidRequest, JSON.stringify(payload))
    }
    assert.equal(upstream.requests.length, 0, "validation happens before the gate and the upstream")
  } finally {
    await upstream.close()
  }
})

test("n=1 with auto size and b64_json is accepted", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [imageFrame({ role: "generated-image", id: "i", result: "AAA" }), "[DONE]"])
  })
  try {
    const response = await imageCall(loader, { prompt: "ok", n: 1, size: "auto", response_format: "b64_json" })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.length, 1)
  } finally {
    await upstream.close()
  }
})

test("an image limit frame answers 429 and an image processing failure answers 502", async () => {
  const limited = await imageUpstream((request, response) => {
    jsonReply(response, 429, { action: "error", type: "ERR_IMAGE_GENERATION_LIMIT" })
  })
  try {
    const response = await imageCall(limited.loader, { prompt: "duck" })
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error.code, CODES.rateLimited)
  } finally {
    await limited.upstream.close()
  }

  const broken = await imageUpstream((request, response) => {
    jsonReply(response, 502, { action: "error", type: "ERR_IMAGE_PROCESSING" })
  })
  try {
    const response = await imageCall(broken.loader, { prompt: "duck" })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.upstreamError)
  } finally {
    await broken.upstream.close()
  }
})

test("a turn that produced no image frame answers 502 and mentions the switch", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [{ action: "success", role: "assistant", message: "I cannot draw" }, "[DONE]"])
  })
  try {
    const response = await imageCall(loader, { prompt: "duck" })
    assert.equal(response.status, 502)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.upstreamError)
    assert.match(payload.error.message, /GenerateImage/)
  } finally {
    await upstream.close()
  }
})

test("a per-image failure frame without any image answers 429", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [
      imageFrame({
        role: "ui-component",
        name: "generate-image",
        data: { status: "error", error: "image_generation_limit" },
      }),
      "[DONE]",
    ])
  })
  try {
    const response = await imageCall(loader, { prompt: "duck" })
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error.code, CODES.rateLimited)
  } finally {
    await upstream.close()
  }
})

test("a chat request that mentions an image model still goes to the chat route", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [{ action: "success", role: "assistant", message: "ok" }, "[DONE]"])
  })
  try {
    const response = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `duckai/${IMAGE_MODEL_ID}`, messages: [{ role: "user", content: "draw" }] }),
    })
    assert.equal(response.status, 400)
    assert.equal(upstream.requests.length, 0)
  } finally {
    await upstream.close()
  }
})

test("the image route is not an SSE endpoint: it answers one JSON body", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [imageFrame({ role: "generated-image", id: "i", result: "AAA" }), "[DONE]"])
  })
  try {
    const response = await imageCall(loader, { prompt: "duck" })
    const text = await response.text()
    assert.equal(text.includes("data: "), false, "the image route must not relay SSE frames")
    assert.equal(typeof JSON.parse(text).data, "object")
  } finally {
    await upstream.close()
  }
})

test("collectSSE is not used by the image route and the chat route still streams", async () => {
  const { upstream, loader } = await imageUpstream((request, response) => {
    streamImages(response, [{ action: "success", role: "assistant", message: "text" }, "[DONE]"])
  })
  try {
    const streamed = await loader.fetch("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
    })
    const { frames } = await collectSSE(streamed)
    assert.deepEqual(frames[frames.length - 1].data, "[DONE]")
  } finally {
    await upstream.close()
  }
})
