import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { CHALLENGE_HEADER, FE_VERSION, STATUS_PATH, UA } from "../src/context.mjs"
import { CODES } from "../src/errors.mjs"
import {
  buildChallengeHeader,
  buildFreshChallenge,
  forgetChallenge,
  forgetFeVersion,
  resolveFeVersion,
} from "../src/upstream.mjs"
import {
  BROKEN_CHALLENGE_SOURCE,
  CHALLENGE_DIR,
  SYNTHETIC_CHALLENGE_SOURCE,
  capturedChallenges,
  challengeHeaderValue,
  challengePayloadOf,
  chatCall,
  collectSSE,
  mount,
  sse,
  textOfSSE,
} from "./helpers.mjs"

function sha256Base64(text) {
  return createHash("sha256").update(String(text), "utf8").digest("base64")
}

test("challenge payload is base64 JSON with three server hashes and three SHA-256 client hashes", async () => {
  const built = await buildChallengeHeader({ source: SYNTHETIC_CHALLENGE_SOURCE })
  const payload = challengePayloadOf(built.header)

  assert.ok(/^[A-Za-z0-9+/]+=*$/.test(built.header), "header must be plain base64")
  assert.deepEqual(payload.server_hashes, ["server-hash-one", "server-hash-two", "server-hash-three"])
  assert.deepEqual(payload.client_hashes, [
    sha256Base64(UA),
    sha256Base64("client-hash-two"),
    sha256Base64("client-hash-three"),
  ])
  for (const value of payload.client_hashes) {
    assert.equal(Buffer.from(value, "base64").length, 32, "each client hash must be 32 raw bytes")
  }
  assert.match(payload.signals[0].probe, /^\d+$/, "the DOM shim must have produced a metric")
  assert.equal(payload.signals[0].frame, "probe", "the iframe shim must expose srcdoc as the frame body")
  assert.equal(payload.meta.challenge_id, "synthetic-challenge-id")
  assert.equal(payload.meta.origin, "https://duck.ai")
  assert.equal(payload.meta.stack, "no-stack")
  assert.match(String(payload.meta.duration), /^\d+$/)
})

test("the header is exactly the base64 of the payload object", async () => {
  const built = await buildChallengeHeader({ source: SYNTHETIC_CHALLENGE_SOURCE })
  assert.deepEqual(challengePayloadOf(built.header), built.payload)
  assert.deepEqual(Object.keys(built.payload).sort(), ["client_hashes", "meta", "server_hashes", "signals"])
})

test("no plaintext client value survives into the payload", async () => {
  const built = await buildChallengeHeader({ source: SYNTHETIC_CHALLENGE_SOURCE })
  assert.ok(!built.payload.client_hashes.includes("client-hash-two"))
  assert.ok(!built.payload.client_hashes.includes(UA))
})

test("a broken challenge source is refetched up to three times, then reported as a challenge failure", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(BROKEN_CHALLENGE_SOURCE) })
      response.end("{}")
      return
    }
    response.writeHead(500)
    response.end("must not be reached")
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 429)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.rateLimited)
    assert.equal(upstream.countOf(STATUS_PATH), 3, "the challenge source must be refetched three times")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 0, "no chat request may be sent without a challenge")
  } finally {
    await upstream.close()
  }
})

test("a status endpoint without the challenge header is also retried three times", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.upstreamError)
    assert.equal(upstream.countOf(STATUS_PATH), 3)
  } finally {
    await upstream.close()
  }
})

test("buildFreshChallenge throws an ApiError when every attempt returns a broken source", async () => {
  const upstream = await mount((request, response, body, pathname) => {
    response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(BROKEN_CHALLENGE_SOURCE) })
    response.end("{}")
  })

  try {
    await assert.rejects(
      () => buildFreshChallenge({ fetchImpl: fetch, statusBase: upstream.upstream.url, attempts: 2 }),
      (error) => error.code === CODES.rateLimited && error.retryHint === "challenge",
    )
    assert.equal(upstream.upstream.countOf(STATUS_PATH), 2, "attempts is the total, not the extra")
  } finally {
    await upstream.upstream.close()
  }
})

test("the rotated x-vqd-hash-1 from a success response is reused by the next chat", async () => {
  const rotated = challengeHeaderValue(JSON.stringify({ server_hashes: [], client_hashes: ["rotated"], meta: { v: "1" } }))
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(SYNTHETIC_CHALLENGE_SOURCE) })
      response.end("{}")
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream", [CHALLENGE_HEADER]: rotated })
    response.write(sse({ action: "success", role: "assistant", message: "ok" }))
    response.end(sse("[DONE]"))
  })

  try {
    const first = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "one" }] })
    await collectSSE(first)
    const second = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "two" }] })
    await collectSSE(second)

    assert.equal(upstream.countOf(STATUS_PATH), 1, "the rotated value must avoid a second status call")
    const chats = upstream.requests.filter((request) => request.path === "/duckchat/v1/chat")
    assert.equal(chats.length, 2)
    assert.equal(chats[1].headers[CHALLENGE_HEADER], rotated, "the second chat must send the rotated value")
    assert.notEqual(chats[0].headers[CHALLENGE_HEADER], rotated)
  } finally {
    await upstream.close()
  }
})

test("every chat fetches a fresh challenge when the response does not rotate one", async () => {
  let served = 0
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      served += 1
      const source = `(() => ({
        server_hashes: ["s-${served}"],
        client_hashes: ["c-${served}"],
        signals: [],
        meta: { v: "1", challenge_id: "challenge-${served}" },
      }))()`
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(source) })
      response.end("{}")
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(sse({ action: "success", role: "assistant", message: "ok" }))
    response.end(sse("[DONE]"))
  })

  try {
    for (const text of ["one", "two", "three"]) {
      const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: text }] })
      await collectSSE(response)
    }
    assert.equal(upstream.countOf(STATUS_PATH), 3, "no rotated value means one status call per chat")

    const headers = upstream.requests
      .filter((request) => request.path === "/duckchat/v1/chat")
      .map((request) => request.headers[CHALLENGE_HEADER])
    assert.equal(new Set(headers).size, 3, "the challenge is randomised per request")
    for (const [index, header] of headers.entries()) {
      assert.equal(challengePayloadOf(header).meta.challenge_id, `challenge-${index + 1}`)
    }
  } finally {
    await upstream.close()
  }
})

test("a 418 ERR_CHALLENGE is answered by fetching one fresh challenge and retrying once", async () => {
  let challenges = 0
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      challenges += 1
      const source = `(() => ({
        server_hashes: ["s-${challenges}"],
        client_hashes: ["c-${challenges}"],
        signals: [],
        meta: { v: "1", challenge_id: "challenge-${challenges}" },
      }))()`
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(source) })
      response.end("{}")
      return
    }
    if (upstream.countOf("/duckchat/v1/chat") <= 1) {
      response.writeHead(418, { "content-type": "application/json" })
      response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(sse({ action: "success", role: "assistant", message: "second time" }))
    response.end(sse("[DONE]"))
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 200)
    assert.equal(textOfSSE((await collectSSE(response)).frames), "second time")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 2, "exactly one retry")
    assert.equal(upstream.countOf(STATUS_PATH), 2, "one challenge for the first try, one for the retry")
  } finally {
    await upstream.close()
  }
})

test("the challenge header is sent on the chat request and decoded as the built payload", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(SYNTHETIC_CHALLENGE_SOURCE) })
      response.end("{}")
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(sse({ action: "success", role: "assistant", message: "ok" }))
    response.end(sse("[DONE]"))
  })

  try {
    await collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }))
    const chatRequest = upstream.requests.find((request) => request.path === "/duckchat/v1/chat")
    const payload = challengePayloadOf(chatRequest.headers[CHALLENGE_HEADER])
    assert.equal(payload.server_hashes.length, 3)
    assert.equal(payload.client_hashes.length, 3)
    assert.equal(payload.meta.challenge_id, "synthetic-challenge-id")
    assert.equal(payload.meta.origin, "https://duck.ai")
    assert.equal(chatRequest.headers.accept, "text/event-stream")
    assert.equal(chatRequest.headers.origin, "https://duck.ai")
    assert.equal(chatRequest.headers[`x-fe-version`], FE_VERSION)
    assert.ok(chatRequest.headers["x-duckai-response-id"])
  } finally {
    await upstream.close()
  }
})

test("x-fe-version discovery reads data-version-tag and data-version-sha once, then caches", async () => {
  const html = '<html data-version-tag="serp_test_1" data-version-sha="deadbeef"></html>'
  const { upstream, loader } = await mount(
    (request, response, body, pathname) => {
      if (pathname === "/") {
        response.writeHead(200, { "content-type": "text/html" })
        response.end(html)
        return
      }
      if (pathname === STATUS_PATH) {
        response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(SYNTHETIC_CHALLENGE_SOURCE) })
        response.end("{}")
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(sse({ action: "success", role: "assistant", message: "ok" }))
      response.end(sse("[DONE]"))
    },
    { factory: { discoverFeVersion: true } },
  )

  try {
    for (const text of ["one", "two"]) {
      const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: text }] })
      await collectSSE(response)
    }
    const chats = upstream.requests.filter((request) => request.path === "/duckchat/v1/chat")
    assert.equal(chats[0].headers["x-fe-version"], "serp_test_1-deadbeef")
    assert.equal(chats[1].headers["x-fe-version"], "serp_test_1-deadbeef")
    assert.equal(upstream.requests.filter((request) => request.path === "/").length, 1, "discovery is cached")
  } finally {
    await upstream.close()
  }
})

test("resolveFeVersion falls back to the constant when the site has no version attributes", async () => {
  const { upstream } = await mount((request, response) => {
    response.writeHead(200, { "content-type": "text/html" })
    response.end("<html>no version here</html>")
  })
  try {
    forgetFeVersion()
    const version = await resolveFeVersion({ fetchImpl: fetch, siteBase: upstream.url })
    assert.equal(version, FE_VERSION)
  } finally {
    await upstream.close()
  }
})

test("forgetChallenge drops the rotated value so the next chat refetches", async () => {
  const rotated = challengeHeaderValue(JSON.stringify({ server_hashes: [], client_hashes: ["rotated"], meta: { v: "1" } }))
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(SYNTHETIC_CHALLENGE_SOURCE) })
      response.end("{}")
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream", [CHALLENGE_HEADER]: rotated })
    response.write(sse({ action: "success", role: "assistant", message: "ok" }))
    response.end(sse("[DONE]"))
  })

  try {
    await collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "one" }] }))
    forgetChallenge()
    await collectSSE(await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "two" }] }))
    assert.equal(upstream.countOf(STATUS_PATH), 2)
  } finally {
    await upstream.close()
  }
})

const captured = capturedChallenges()

test(
  "every captured challenge source still builds a usable header",
  { skip: captured.length === 0 ? `no captured challenges under ${CHALLENGE_DIR}` : false },
  async () => {
    for (const { name, source } of captured) {
      const built = await buildChallengeHeader({ source, timeoutMs: 5_000 })
      const payload = challengePayloadOf(built.header)
      assert.equal(payload.server_hashes.length, 3, `${name}: three server hashes`)
      assert.equal(payload.client_hashes.length, 3, `${name}: three client hashes`)
      assert.ok(payload.meta.challenge_id, `${name}: meta.challenge_id`)
      assert.equal(payload.meta.origin, "https://duck.ai", `${name}: meta.origin`)
    }
  },
)

test(
  "three different captured samples are served to the plugin and every request gets its own header",
  { skip: captured.length < 3 ? `need three captured challenges under ${CHALLENGE_DIR}` : false },
  async () => {
    const samples = captured.slice(0, 3)
    let index = 0
    const { upstream, loader } = await mount((request, response, body, pathname) => {
      if (pathname === STATUS_PATH) {
        const sample = samples[index % samples.length]
        index += 1
        response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(sample.source) })
        response.end("{}")
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(sse({ action: "success", role: "assistant", message: sample.name }))
      response.end(sse("[DONE]"))
    })

    try {
      for (const text of ["one", "two", "three"]) {
        const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: text }] })
        assert.equal(textOfSSE((await collectSSE(response)).frames), samples[upstream.countOf(STATUS_PATH) - 1].name)
      }
      const headers = upstream.requests
        .filter((request) => request.path === "/duckchat/v1/chat")
        .map((request) => request.headers[CHALLENGE_HEADER])
      assert.equal(new Set(headers).size, 3, "three different captured sources must give three different headers")
      for (const header of headers) {
        const payload = challengePayloadOf(header)
        assert.equal(payload.server_hashes.length, 3)
        assert.equal(payload.client_hashes.length, 3)
        assert.equal(payload.meta.origin, "https://duck.ai")
      }
    } finally {
      await upstream.close()
    }
  },
)
