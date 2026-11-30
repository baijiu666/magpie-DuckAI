import assert from "node:assert/strict"
import { test } from "node:test"
import { ICON, MODELS, PROVIDER, SESSION_HEADER, UA } from "../src/context.mjs"
import { CODES } from "../src/errors.mjs"
import { _internal } from "../index.mjs"
import {
  chatCall,
  collectSSE,
  finishReasonsOf,
  mount,
  sse,
  textOfSSE,
} from "./helpers.mjs"

function chatUpstream(chatHandler, options = {}) {
  return mount((request, response, body, pathname) => {
    if (pathname === "/duckchat/v1/chat") {
      chatHandler(request, response, body)
      return
    }
    response.writeHead(404)
    response.end("no route")
  }, options)
}

function streamFrames(response, frames, headers = {}) {
  response.writeHead(200, { "content-type": "text/event-stream", ...headers })
  for (const frame of frames) response.write(sse(frame))
  response.end()
}

const assistant = (value) => ({ action: "success", role: "assistant", ...value })

test("streaming chat relays the assistant role, the deltas, finish_reason and [DONE]", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [
      assistant({ message: "你好" }),
      "[PING]",
      assistant({ message: "，世界" }),
      "[CHAT_TITLE:greeting]",
      assistant({ content: [{ type: "text", text: "。" }] }),
      JSON.stringify({ action: "success", role: "tool-invocation", toolName: "WebSearch" }),
      "[DONE]",
    ])
  })

  try {
    const response = await chatCall(loader, {
      model: "duckai/gpt-6-luna",
      stream: true,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "say hi" },
      ],
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /text\/event-stream/)

    const { frames, text } = await collectSSE(response)
    assert.equal(frames[0].json.choices[0].delta.role, "assistant")
    assert.equal(textOfSSE(frames), "你好，世界。")
    assert.deepEqual(finishReasonsOf(frames), ["stop"])
    assert.equal(frames[frames.length - 1].data, "[DONE]")
    assert.ok(!text.includes("[PING]"), "control markers must not leak")
    assert.ok(!text.includes("CHAT_TITLE"), "control markers must not leak")
    assert.ok(!text.includes("WebSearch"), "tool frames must not leak")
    assert.equal(frames[0].json.model, "duckai/gpt-6-luna", "the model label is echoed, prefix included")
  } finally {
    await upstream.close()
  }
})

test("the chat request carries the documented body and entry headers", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
  })

  try {
    await collectSSE(
      await chatCall(loader, {
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "ignored" } }],
      }),
    )
    const request = upstream.requests.find((entry) => entry.path === "/duckchat/v1/chat")
    assert.ok(request, "the chat request must reach the upstream")
    assert.equal(request.headers.accept, "text/event-stream")
    assert.equal(request.headers["user-agent"], UA)
    assert.equal(request.headers["sec-fetch-mode"], "cors", "the shape gate needs exactly this")
    assert.equal(request.headers.origin, undefined, "no browser-only headers")
    assert.equal(request.headers.referer, undefined)
    assert.equal(request.headers["x-vqd-hash-1"], undefined, "the default path sends no JSA")
    assert.equal(request.headers["x-fe-version"], undefined)

    const body = request.json()
    assert.equal(body.model, "gpt-6-luna", "the provider prefix must be stripped")
    assert.deepEqual(body.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }])
    assert.deepEqual(
      Object.keys(body).sort(),
      [
        "canDelegateImageGeneration",
        "canShowGreeting",
        "canUploadFiles",
        "canUseApproxLocation",
        "canUseTools",
        "canUseWebSearch",
        "messages",
        "model",
        "reasoningEffort",
        "replySuggestionsVersion",
      ],
      "the upstream body must not carry OpenAI-only fields",
    )
    assert.equal(body.canUseTools, false, "the chat surface does not claim tools")
    assert.equal(body.canUseWebSearch, false)
    assert.equal(body.canUploadFiles, false)
    assert.equal(body.canDelegateImageGeneration, null)
    assert.equal(body.reasoningEffort, "none")
    assert.equal(body.stream, undefined, "OpenAI-only fields must not be forwarded")
    assert.equal(body.tools, undefined)
  } finally {
    await upstream.close()
  }
})

test("include_usage adds exactly one usage chunk with empty choices", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [assistant({ message: "abcdefgh" }), "[DONE]"])
  })
  try {
    const { frames } = await collectSSE(
      await chatCall(loader, {
        model: "gpt-6-luna",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "count the tokens" }],
      }),
    )
    const usageFrames = frames.filter((frame) => frame.json?.usage)
    assert.equal(usageFrames.length, 1)
    assert.deepEqual(usageFrames[0].json.choices, [])
    assert.ok(usageFrames[0].json.usage.total_tokens >= 2)
    assert.equal(frames[frames.length - 1].data, "[DONE]")
  } finally {
    await upstream.close()
  }
})

test("a non-streaming request answers one chat.completion", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [assistant({ message: "hello there" }), "[DONE]"])
  })
  try {
    const response = await chatCall(loader, {
      model: "gpt-6-luna",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /application\/json/)
    const payload = await response.json()
    assert.equal(payload.object, "chat.completion")
    assert.equal(payload.choices[0].message.role, "assistant")
    assert.equal(payload.choices[0].message.content, "hello there")
    assert.equal(payload.choices[0].finish_reason, "stop")
    assert.ok(payload.usage.total_tokens >= 2)
  } finally {
    await upstream.close()
  }
})

test("a mid-stream error becomes an error frame followed by [DONE]", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [
      assistant({ message: "partial" }),
      JSON.stringify({ action: "error", status: 500, type: "ERR_SERVICE_UNAVAILABLE" }),
      "[DONE]",
    ])
  })
  try {
    const { frames, text } = await collectSSE(
      await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
    )
    assert.equal(textOfSSE(frames), "partial")
    const errorFrame = frames.find((frame) => frame.json?.error)
    assert.equal(errorFrame.json.error.code, CODES.upstreamUnavailable)
    assert.deepEqual(finishReasonsOf(frames), [])
    assert.ok(text.trimEnd().endsWith("data: [DONE]"))
  } finally {
    await upstream.close()
  }
})

test("ERR_BN_LIMIT answers 502 upstream_client_rejected without a sign-in hint", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    response.writeHead(418, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_BN_LIMIT", overrideCode: "d0d7" }))
  })
  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal(response.headers.get("x-magpie-sign-in"), null)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.clientRejected)
    assert.equal(payload.error.status, 502)
    assert.match(payload.error.message, /d0d7/)
    assert.match(payload.error.message, /不是额度问题/)
  } finally {
    await upstream.close()
  }
})

test("a removed model answers 404 and an input limit answers 400", async () => {
  const removed = await chatUpstream((request, response) => {
    response.writeHead(418, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_MODEL_REMOVED" }))
  })
  try {
    const response = await chatCall(removed.loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, CODES.modelNotFound)
  } finally {
    await removed.upstream.close()
  }

  const tooLong = await chatUpstream((request, response) => {
    response.writeHead(413, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 413, type: "ERR_INPUT_LIMIT" }))
  })
  try {
    const response = await chatCall(tooLong.loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, CODES.invalidRequest)
  } finally {
    await tooLong.upstream.close()
  }
})

test("an upstream 429 answers 429 and an upstream 5xx answers 503", async () => {
  const limited = await chatUpstream((request, response) => {
    response.writeHead(429, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 429, type: "ERR_RATE_LIMIT" }))
  })
  try {
    const response = await chatCall(limited.loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error.code, CODES.rateLimited)
    assert.equal(response.headers.get("x-magpie-sign-in"), null)
  } finally {
    await limited.upstream.close()
  }

  const broken = await chatUpstream((request, response) => {
    response.writeHead(503, { "content-type": "text/html" })
    response.end("<html>busy</html>")
  })
  try {
    const response = await chatCall(broken.loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 503)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.upstreamUnavailable)
    assert.match(payload.error.message, /HTTP 503/)
  } finally {
    await broken.upstream.close()
  }
})

test("a blocked country answers 403 without the sign-in marker", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    response.writeHead(403, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 403, type: "ERR_COUNTRY_NOT_SUPPORTED" }))
  })
  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("x-magpie-sign-in"), null, "a region lock must not keep the account")
    assert.equal((await response.json()).error.code, CODES.countryNotSupported)
  } finally {
    await upstream.close()
  }
})

test("a 200 that is not an event stream is treated as an error, not relayed", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_BN_LIMIT", overrideCode: "d0d7" }))
  })
  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.clientRejected)
  } finally {
    await upstream.close()
  }
})



function quickTierOf(efforts) {
  if (efforts.length === 0) return ""
  return efforts.includes("none") ? "none" : efforts[0]
}

test("each model asks for its quickest granted tier, and omits the field when nothing is granted", async () => {
  const bodies = new Map()
  const { upstream, loader } = await chatUpstream((request, response, body) => {
    const parsed = JSON.parse(body)
    bodies.set(parsed.model, parsed)
    streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
  })
  try {
    for (const model of MODELS) {
      await collectSSE(await chatCall(loader, { model: model.id, messages: [{ role: "user", content: "hi" }] }))
      const body = bodies.get(model.id)
      assert.ok(body, `${model.id}: one upstream chat call expected`)
      const expected = quickTierOf(model.efforts)
      if (expected) {
        assert.equal(body.reasoningEffort, expected, `${model.id}: quick tier for ${JSON.stringify(model.efforts)}`)
        assert.ok(model.efforts.includes(body.reasoningEffort), `${model.id}: never ask for an ungranted tier`)
      } else {
        assert.equal(
          "reasoningEffort" in body,
          false,
          `${model.id}: nothing is granted, so the request must carry no reasoningEffort`,
        )
      }
    }
  } finally {
    await upstream.close()
  }
})

test("no plugin option is declared, and no option-driven field reaches the request", async () => {
  const bodies = new Map()
  const { upstream, plugin, loader } = await chatUpstream((request, response, body) => {
    const parsed = JSON.parse(body)
    bodies.set(parsed.model, parsed)
    streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
  })
  try {
    assert.equal(plugin.auth.options, undefined, "the plugin exposes no option since 0.1.4")
    for (const model of MODELS) {
      await collectSSE(await chatCall(loader, { model: model.id, messages: [{ role: "user", content: "hi" }] }))
      const body = bodies.get(model.id)
      assert.ok(body, `${model.id}: one upstream chat call expected`)
      assert.equal("reasoning_mode" in body, false, `${model.id}: the removed option must never reach the wire`)
      if (body.reasoningEffort !== undefined) {
        assert.ok(model.efforts.includes(body.reasoningEffort), `${model.id}: only a granted tier may be sent`)
        assert.ok(!["medium", "high"].includes(body.reasoningEffort), `${model.id}: no static model grants these`)
      }
    }
  } finally {
    await upstream.close()
  }
})

test("the gate serialises concurrent chats, so two requests never overlap upstream", async () => {
  let inFlight = 0
  let maxInFlight = 0
  const { upstream, loader } = await chatUpstream(
    (request, response) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      response.on("finish", () => {
        inFlight -= 1
      })
      streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
    },
    { factory: { minGapMs: 60 } },
  )
  try {
    await Promise.all([
      collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "one" }] })),
      collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "two" }] })),
    ])
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 2)
    assert.equal(maxInFlight, 1, "the gate must keep the upstream concurrency at one")
  } finally {
    await upstream.close()
  }
})

test("each plugin instance owns its request gate, so a later instance cannot clobber it", async () => {
  const arrivals = { slow: [], fast: [] }
  const recording = (label) => (request, response) => {
    arrivals[label].push(Date.now())
    streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
  }
  const slow = await chatUpstream(recording("slow"), { factory: { minGapMs: 400 } })
  const fast = await chatUpstream(recording("fast"), { factory: { minGapMs: 0 } })
  const send = async (loader, text) =>
    collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: text }] }))
  try {
    await Promise.all([send(slow.loader, "one"), send(slow.loader, "two")])
    assert.equal(arrivals.slow.length, 2)
    const slowGap = arrivals.slow[1] - arrivals.slow[0]
    assert.ok(slowGap >= 300, `the first instance must keep its own 400 ms gate, its two calls were ${slowGap} ms apart`)

    await Promise.all([send(fast.loader, "three"), send(fast.loader, "four")])
    assert.equal(arrivals.fast.length, 2)
    const fastGap = arrivals.fast[1] - arrivals.fast[0]
    assert.ok(fastGap < 300, `the second instance must keep its own zero gap, its two calls were ${fastGap} ms apart`)
  } finally {
    await slow.upstream.close()
    await fast.upstream.close()
  }
})

test("cancelling a stream leaves no unhandled rejection", async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on("unhandledRejection", onRejection)

  const { upstream, loader } = await chatUpstream((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(sse(assistant({ message: "hello" })))
    setTimeout(() => {
      try {
        response.end(sse("[DONE]"))
      } catch {
        return
      }
    }, 150)
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    const reader = response.body.getReader()
    await reader.read()
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.deepEqual(rejections, [], `no unhandled rejection: ${rejections.map(String)}`)
  } finally {
    process.off("unhandledRejection", onRejection)
    await upstream.close()
  }
})

test("the injected fetch is the only transport: no ambient network is used", async () => {
  const { upstream, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [assistant({ message: "offline" }), "[DONE]"])
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error("ambient network must not be used by the plugin")
  }
  try {
    const { frames } = await collectSSE(
      await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
    )
    assert.equal(textOfSSE(frames), "offline")
    for (const request of upstream.requests) {
      assert.match(request.path, /^\/duckchat\/v1\//, "every call must go to the fake upstream")
    }
  } finally {
    globalThis.fetch = originalFetch
    await upstream.close()
  }
})

test("the auth surface is one anonymous identity that enables without a browser", async () => {
  const { upstream, plugin } = await mount(() => {})
  try {
    assert.equal(plugin.auth.provider, PROVIDER)
    assert.equal(plugin.auth.single, true)
    assert.equal(plugin.auth.maxConcurrency, 1)
    assert.equal(plugin.auth.icon, ICON)
    assert.equal(await plugin.auth.refresh(), undefined)
    assert.equal(plugin.auth.options, undefined, "no plugin option may be declared")

    const flow = await plugin.auth.methods[0].authorize()
    assert.equal(flow.url, "")
    assert.equal(flow.opened, true)
    const result = await flow.callback()
    assert.equal(result.type, "success")
    assert.equal(result.access, "anonymous")
    assert.equal(result.refresh, "anonymous")
    assert.equal(result.expires, 0)
    assert.ok(result.accountId)
    assert.equal(result.uid, _internal.ANONYMOUS_UID)
  } finally {
    await upstream.close()
  }
})

test("chat.headers forwards the session id to the upstream call", async () => {
  const { upstream, plugin, loader } = await chatUpstream((request, response) => {
    streamFrames(response, [assistant({ message: "ok" }), "[DONE]"])
  })
  try {
    const output = {}
    await plugin["chat.headers"]({ sessionID: "session-1" }, output)
    assert.equal(output.headers[SESSION_HEADER], "session-1")

    const untouched = {}
    await plugin["chat.headers"]({ sessionID: "" }, untouched)
    assert.equal(untouched.headers, undefined)

    const trimmed = {}
    await plugin["chat.headers"]({ sessionID: "  session-2  " }, trimmed)
    assert.equal(trimmed.headers[SESSION_HEADER], "session-2")

    await collectSSE(
      await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }, {
        headers: { [SESSION_HEADER]: "session-1" },
      }),
    )
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1)
  } finally {
    await upstream.close()
  }
})
