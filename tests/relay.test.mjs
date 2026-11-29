import assert from "node:assert/strict"
import { test } from "node:test"
import { ApiError, CODES } from "../src/errors.mjs"
import {
  chunkOf,
  collectFrames,
  collectImage,
  completionOf,
  estimateUsage,
  frameTexts,
  hasTerminalMarker,
  readFrame,
  readImageFrame,
  sseResponse,
  streamFramesToOpenAI,
  stripControlMarkers,
  textChunks,
} from "../src/relay.mjs"
import { collectSSE, finishReasonsOf, sse, textOfSSE } from "./helpers.mjs"

async function* generate(chunks) {
  for (const chunk of chunks) yield chunk
}

function assistantFrame(value) {
  return JSON.stringify({ action: "success", role: "assistant", ...value })
}

test("readFrame: plain text is content, JSON text frames are content", () => {
  assert.deepEqual(readFrame("hello"), { kind: "text", text: "hello" })
  assert.deepEqual(readFrame(assistantFrame({ message: "你好" })), { kind: "text", text: "你好" })
  assert.deepEqual(readFrame(assistantFrame({ content: [{ type: "text", text: "parts" }] })), {
    kind: "text",
    text: "parts",
  })
  assert.deepEqual(readFrame(assistantFrame({ text: "flat" })), { kind: "text", text: "flat" })
})

test("readFrame: control frames never become content", () => {
  for (const frame of ["[PING]", "[CHAT_TITLE:hi there]", "[LIMIT_CONVERSATION]", "[FIXED_COST_WINDOW_USAGE:1]"]) {
    assert.deepEqual(readFrame(frame), { kind: "ignored" }, frame)
  }
  assert.deepEqual(readFrame(JSON.stringify({ action: "success", role: "tool-invocation", toolName: "WebSearch" })), {
    kind: "ignored",
  })
  assert.deepEqual(readFrame(JSON.stringify({ action: "success", role: "user" })), { kind: "ignored" })
  assert.deepEqual(readFrame("   "), { kind: "empty" })
})

test("readFrame: control markers are stripped out of real text", () => {
  assert.equal(stripControlMarkers("[PING]hello[PING]"), "hello")
  assert.equal(stripControlMarkers("a[CHAT_TITLE:x]b"), "ab")
  assert.deepEqual(readFrame("[PING]hello[PING]"), { kind: "text", text: "hello" })
})

test("readFrame: [DONE] terminates, including with a suffix", () => {
  assert.equal(hasTerminalMarker("[DONE]"), true)
  assert.deepEqual(readFrame("[DONE]"), { kind: "terminal" })
  assert.deepEqual(readFrame("[DONE]  "), { kind: "terminal" })
  assert.equal(readFrame("[DONE]trailing").terminal, true)
  assert.equal(hasTerminalMarker("done"), false)
})

test("readFrame: error frames are recognised by action or by ERR_ type", () => {
  const byAction = readFrame(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
  assert.equal(byAction.kind, "error")
  const byType = readFrame(JSON.stringify({ status: 500, type: "ERR_SERVICE_UNAVAILABLE" }))
  assert.equal(byType.kind, "error")
  assert.deepEqual(byType.payload.type, "ERR_SERVICE_UNAVAILABLE")
})

test("frameTexts: splits lines, handles CRLF, ignores sse field lines", async () => {
  const source = generate(['data: one\r\nevent: ping\nid: 4\nretry: 10\n: comment\n\ndata: two\n', "data: three"])
  const frames = []
  for await (const frame of frameTexts(source)) frames.push(frame)
  assert.deepEqual(frames, ["one", "two", "three"])
})

test("textChunks: a multi-byte character split across reads is reassembled", async () => {
  const bytes = new TextEncoder().encode("世界")
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 2))
      controller.enqueue(bytes.slice(2))
      controller.close()
    },
  })
  const out = []
  for await (const chunk of textChunks(stream.getReader())) out.push(chunk)
  assert.equal(out.join(""), "世界")
})

test("textChunks: no reader still finishes", async () => {
  const out = []
  for await (const chunk of textChunks(null)) out.push(chunk)
  assert.deepEqual(out, [])
})

test("the OpenAI stream starts with the assistant role and ends with [DONE]", async () => {
  const { frames } = await collectSSE(
    new Response(
      streamFramesToOpenAI({
        source: generate([sse(assistantFrame({ message: "你" })), sse(assistantFrame({ message: "好" })), sse("[DONE]")]),
        model: "duckai/gpt-6-luna",
      }),
    ),
  )
  assert.equal(frames[0].json.choices[0].delta.role, "assistant")
  assert.equal(textOfSSE(frames), "你好")
  assert.deepEqual(finishReasonsOf(frames), ["stop"])
  assert.equal(frames[frames.length - 1].data, "[DONE]")
  assert.equal(frames[0].json.object, "chat.completion.chunk")
  assert.equal(frames[0].json.model, "duckai/gpt-6-luna")
})

test("the OpenAI stream sends one usage chunk only when include_usage is asked for", async () => {
  const withUsage = await collectSSE(
    new Response(
      streamFramesToOpenAI({ source: generate([sse(assistantFrame({ message: "abc" }))]), model: "m", includeUsage: true, promptChars: 40 }),
    ),
  )
  const usageFrames = withUsage.frames.filter((frame) => frame.json?.usage)
  assert.equal(usageFrames.length, 1)
  assert.deepEqual(usageFrames[0].json.choices, [])
  assert.ok(usageFrames[0].json.usage.total_tokens >= 2)
  assert.ok(usageFrames[0].json.usage.prompt_tokens >= 1)
  assert.equal(withUsage.frames[withUsage.frames.length - 1].data, "[DONE]")

  const withoutUsage = await collectSSE(
    new Response(streamFramesToOpenAI({ source: generate([sse(assistantFrame({ message: "abc" }))]), model: "m" })),
  )
  assert.equal(withoutUsage.frames.filter((frame) => frame.json?.usage).length, 0)
})

test("an empty upstream answer becomes a readable note instead of an empty message", async () => {
  const { frames } = await collectSSE(new Response(streamFramesToOpenAI({ source: generate([]), model: "m" })))
  assert.match(textOfSSE(frames), /没有返回文本内容/)
  assert.deepEqual(finishReasonsOf(frames), ["stop"])
})

test("a mid-stream error becomes an error frame followed by [DONE], with no finish_reason", async () => {
  async function* failing() {
    yield sse(assistantFrame({ message: "partial" }))
    throw new ApiError("上游这一轮没有产出可用回答", { status: 503, code: CODES.upstreamUnavailable })
  }
  const { frames, text } = await collectSSE(new Response(streamFramesToOpenAI({ source: failing(), model: "m" })))
  assert.equal(textOfSSE(frames), "partial")
  const errorFrame = frames.find((frame) => frame.json?.error)
  assert.ok(errorFrame, "an error frame must be sent")
  assert.equal(errorFrame.json.error.code, CODES.upstreamUnavailable)
  assert.equal(errorFrame.json.error.status, 503)
  assert.deepEqual(finishReasonsOf(frames), [], "a broken stream must not claim to have finished")
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true, "the stream must still close with [DONE]")
})

test("an upstream error frame is not relayed as text", async () => {
  const { frames } = await collectSSE(
    new Response(
      streamFramesToOpenAI({
        source: generate([sse(JSON.stringify({ action: "error", status: 429, type: "ERR_RATE_LIMIT" }))]),
        model: "m",
      }),
    ),
  )
  assert.equal(textOfSSE(frames), "")
  const errorFrame = frames.find((frame) => frame.json?.error)
  assert.equal(errorFrame.json.error.code, CODES.rateLimited)
})

test("cancelling the downstream stream calls onCancel once and leaves no rejection", async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on("unhandledRejection", onRejection)

  let cancelled = 0
  async function* slow() {
    yield sse(assistantFrame({ message: "a" }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    yield sse("[DONE]")
  }
  const response = sseResponse(
    streamFramesToOpenAI({
      source: slow(),
      model: "m",
      onCancel: () => {
        cancelled += 1
        return Promise.resolve()
      },
    }),
  )
  try {
    const reader = response.body.getReader()
    await reader.read()
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(cancelled, 1)
    assert.deepEqual(rejections, [], `no unhandled rejection: ${rejections.map(String)}`)
  } finally {
    process.off("unhandledRejection", onRejection)
  }
})

test("collectFrames joins the deltas of a terminated stream", async () => {
  const collected = await collectFrames(
    generate([sse(assistantFrame({ message: "he" })), sse(assistantFrame({ message: "llo" })), sse("[DONE]")]),
  )
  assert.equal(collected.content, "hello")

  const empty = await collectFrames(generate([]))
  assert.match(empty.content, /没有返回文本内容/)
  assert.equal(empty.terminal, false)
})

test("collectFrames throws on an error frame", async () => {
  await assert.rejects(
    () => collectFrames(generate([sse(JSON.stringify({ action: "error", status: 502, type: "ERR_MODEL_REMOVED" }))])),
    (error) => error.status === 404 && error.code === CODES.modelNotFound,
  )
})

test("chunkOf / completionOf / estimateUsage shapes", () => {
  const frame = chunkOf({ id: "x", model: "m", created: 1, delta: { content: "hi" } })
  assert.match(frame, /^data: /)
  assert.ok(frame.endsWith("\n\n"))
  assert.equal(JSON.parse(frame.slice(6)).choices[0].delta.content, "hi")

  const done = completionOf({ id: "x", model: "m", created: 1, content: "hi", promptChars: 40 })
  assert.equal(done.object, "chat.completion")
  assert.equal(done.choices[0].message.role, "assistant")
  assert.equal(done.choices[0].message.content, "hi")
  assert.equal(done.choices[0].finish_reason, "stop")
  assert.ok(done.usage.total_tokens >= 2)
  assert.equal(estimateUsage(0, 0).total_tokens, 2)
  assert.ok(Number.isFinite(estimateUsage(10, 10).prompt_tokens))
})

test("readImageFrame: the three upstream image shapes", () => {
  const generated = readImageFrame(
    JSON.stringify({ action: "success", role: "generated-image", id: "i1", result: "AAA", width: 1024, height: 1024, format: "png" }),
  )
  assert.deepEqual(
    { kind: generated.kind, id: generated.id, base64: generated.base64, format: generated.format },
    { kind: "final", id: "i1", base64: "AAA", format: "png" },
  )
  assert.equal(generated.width, 1024)

  const partial = readImageFrame(JSON.stringify({ action: "success", role: "partial-image", id: "i1", result: "BBB" }))
  assert.equal(partial.kind, "partial")
  assert.equal(partial.format, "png", "a missing format defaults to png")

  const component = readImageFrame(
    JSON.stringify({
      action: "success",
      role: "ui-component",
      name: "generate-image",
      data: { status: "success", b64Image: "CCC", format: "jpeg", width: 512, height: 512, imageTitle: "duck" },
    }),
  )
  assert.equal(component.kind, "final")
  assert.equal(component.base64, "CCC")
  assert.equal(component.format, "jpeg")
  assert.equal(component.title, "duck")

  assert.equal(readImageFrame(JSON.stringify({ role: "assistant", message: "not an image" })), null)
  assert.equal(readImageFrame("plain text"), null)
})

test("readImageFrame: a ui-component error carries the reason", () => {
  const failed = readImageFrame(
    JSON.stringify({
      role: "ui-component",
      name: "generate-image",
      data: { status: "error", error: "image_generation_limit" },
    }),
  )
  assert.equal(failed.kind, "error")
  assert.match(failed.error, /image_generation_limit/)
})

test("collectImage: the last frame for an id wins and partials do not duplicate", async () => {
  const frames = [
    sse(JSON.stringify({ role: "partial-image", id: "i1", result: "first" })),
    sse(JSON.stringify({ role: "partial-image", id: "i1", result: "second" })),
    sse(JSON.stringify({ role: "generated-image", id: "i1", result: "final", width: 1024, height: 1024 })),
    sse("[DONE]"),
  ]
  const collected = await collectImage(generate(frames))
  assert.equal(collected.images.length, 1)
  assert.equal(collected.images[0].base64, "final")
  assert.equal(collected.images[0].kind, "final")
})

test("collectImage: text alongside images is kept and an empty turn reports no image", async () => {
  const withText = await collectImage(generate([sse(assistantFrame({ message: "here you go" })), sse("[DONE]")]))
  assert.equal(withText.images.length, 0)
  assert.equal(withText.text, "here you go")

  await assert.rejects(
    () => collectImage(generate([sse(JSON.stringify({ type: "ERR_IMAGE_GENERATION_LIMIT" }))])),
    (error) => error.status === 429 && error.code === CODES.rateLimited,
  )
})

test("collectImage: a per-image failure without any image throws the image error", async () => {
  await assert.rejects(
    () =>
      collectImage(
        generate([
          sse(
            JSON.stringify({
              role: "ui-component",
              name: "generate-image",
              data: { status: "error", error: "image_generation_limit" },
            }),
          ),
        ]),
      ),
    (error) => error.status === 429 && error.code === CODES.rateLimited && /额度/.test(error.message),
  )
})
