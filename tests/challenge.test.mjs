import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { CHALLENGE_HEADER, STATUS_PATH, UA } from "../src/context.mjs"
import { ApiError, CODES } from "../src/errors.mjs"
import { buildChallengeHeader, buildFreshChallenge } from "../src/upstream.mjs"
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

function streamingChat(response, message = "ok") {
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.write(sse({ action: "success", role: "assistant", message }))
  response.end(sse("[DONE]"))
}

function statusRoute(response, source = SYNTHETIC_CHALLENGE_SOURCE) {
  response.writeHead(200, { "content-type": "application/json", [CHALLENGE_HEADER]: challengeHeaderValue(source) })
  response.end("{}")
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
  assert.equal(JSON.stringify(challengePayloadOf(built.header)), JSON.stringify(built.payload))
  assert.deepEqual(Object.keys(built.payload).sort(), ["client_hashes", "meta", "server_hashes", "signals"])
})

test("no plaintext client value survives into the payload", async () => {
  const built = await buildChallengeHeader({ source: SYNTHETIC_CHALLENGE_SOURCE })
  assert.ok(!built.payload.client_hashes.includes("client-hash-two"))
  assert.ok(!built.payload.client_hashes.includes(UA))
})

test("a status endpoint without the challenge header is refetched three times by default", async () => {
  const { upstream } = await mount((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  try {
    await assert.rejects(() => buildFreshChallenge({ fetchImpl: fetch, statusBase: upstream.url }), ApiError)
    assert.equal(upstream.countOf(STATUS_PATH), 3, "three attempts in total, including the first")
  } finally {
    await upstream.close()
  }
})

test("a broken challenge source is also refetched three times", async () => {
  const { upstream } = await mount((request, response) => statusRoute(response, BROKEN_CHALLENGE_SOURCE))
  try {
    await assert.rejects(() => buildFreshChallenge({ fetchImpl: fetch, statusBase: upstream.url }), ApiError)
    assert.equal(upstream.countOf(STATUS_PATH), 3)
  } finally {
    await upstream.close()
  }
})

test("by default no challenge is fetched and no JSA header is sent", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      statusRoute(response)
      return
    }
    streamingChat(response)
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 200)
    assert.equal(textOfSSE((await collectSSE(response)).frames), "ok")
    assert.equal(upstream.countOf(STATUS_PATH), 0, "the default path must not fetch a challenge")

    const chat = upstream.requests.find((entry) => entry.path === "/duckchat/v1/chat")
    assert.equal(chat.headers[CHALLENGE_HEADER], undefined)
    assert.equal(chat.headers["content-type"], "application/json")
    assert.equal(chat.headers.accept, "text/event-stream")
    assert.equal(chat.headers["user-agent"], UA)
    assert.equal(chat.headers["sec-fetch-mode"], "cors")
    assert.deepEqual(Object.keys(chat.headers).filter((name) => name.startsWith("x-")), [], "no x-* headers are needed")
  } finally {
    await upstream.close()
  }
})

test("with jsa on, a 418 ERR_CHALLENGE buys one fresh challenge and one retry", async () => {
  const { upstream, loader } = await mount(
    (request, response, body, pathname) => {
      if (pathname === STATUS_PATH) {
        statusRoute(response)
        return
      }
      if (upstream.countOf("/duckchat/v1/chat") <= 1) {
        response.writeHead(418, { "content-type": "application/json" })
        response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
        return
      }
      streamingChat(response, "second time")
    },
    { factory: { jsa: true } },
  )

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 200)
    assert.equal(textOfSSE((await collectSSE(response)).frames), "second time")
    assert.equal(upstream.countOf(STATUS_PATH), 1, "one challenge for one retry")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 2, "exactly one retry")

    const chats = upstream.requests.filter((entry) => entry.path === "/duckchat/v1/chat")
    assert.equal(chats[0].headers[CHALLENGE_HEADER], undefined, "the first try carries no challenge")
    const payload = challengePayloadOf(chats[1].headers[CHALLENGE_HEADER])
    assert.equal(payload.server_hashes.length, 3)
    assert.equal(payload.client_hashes.length, 3)
    assert.equal(payload.meta.challenge_id, "synthetic-challenge-id")
    assert.equal(payload.meta.origin, "https://duck.ai")
  } finally {
    await upstream.close()
  }
})

test("with jsa on but an unusable challenge, the challenge error is reported instead of looping", async () => {
  const { upstream, loader } = await mount(
    (request, response, body, pathname) => {
      if (pathname === STATUS_PATH) {
        statusRoute(response, BROKEN_CHALLENGE_SOURCE)
        return
      }
      response.writeHead(418, { "content-type": "application/json" })
      response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
    },
    { factory: { jsa: true } },
  )

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.needsHumanChallenge)
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1, "a broken challenge must not loop")
    assert.equal(upstream.countOf(STATUS_PATH), 3, "the challenge fetch gives up after three tries")
  } finally {
    await upstream.close()
  }
})

test("without jsa, a 418 ERR_CHALLENGE is reported as a human challenge at once", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === STATUS_PATH) {
      statusRoute(response)
      return
    }
    response.writeHead(418, { "content-type": "application/json" })
    response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.needsHumanChallenge)
    assert.match(payload.error.message, /人机验证/)
    assert.equal(upstream.countOf(STATUS_PATH), 0, "no challenge is fetched when jsa is off")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1)
  } finally {
    await upstream.close()
  }
})

test("a 418 ERR_BN_LIMIT never triggers a challenge fetch", async () => {
  const { upstream, loader } = await mount(
    (request, response, body, pathname) => {
      if (pathname === STATUS_PATH) {
        statusRoute(response)
        return
      }
      response.writeHead(418, { "content-type": "application/json" })
      response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_BN_LIMIT", overrideCode: "d0d7" }))
    },
    { factory: { jsa: true } },
  )

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.clientRejected)
    assert.equal(upstream.countOf(STATUS_PATH), 0, "the shape gate is not a challenge")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1)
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
      for (const value of payload.client_hashes) {
        assert.equal(Buffer.from(value, "base64").length, 32, `${name}: 32 raw bytes per hash`)
      }
      assert.ok(payload.meta.challenge_id, `${name}: meta.challenge_id`)
      assert.equal(payload.meta.origin, "https://duck.ai", `${name}: meta.origin`)
    }
  },
)

test(
  "three different captured samples give three different headers",
  { skip: captured.length < 3 ? `need three captured challenges under ${CHALLENGE_DIR}` : false },
  async () => {
    const headers = []
    for (const { source } of captured.slice(0, 3)) {
      const built = await buildChallengeHeader({ source, timeoutMs: 5_000 })
      headers.push(built.header)
    }
    assert.equal(new Set(headers).size, 3, "the challenge is randomised per request")
    for (const header of headers) {
      const payload = challengePayloadOf(header)
      assert.equal(payload.server_hashes.length, 3)
      assert.equal(payload.client_hashes.length, 3)
      assert.equal(payload.meta.origin, "https://duck.ai")
    }
  },
)
