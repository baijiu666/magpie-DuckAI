import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { UA } from "../src/context.mjs"
import { ApiError, CODES } from "../src/errors.mjs"
import { buildChallengeHeader } from "../src/upstream.mjs"
import { chatCall, collectSSE, mount, sse, textOfSSE } from "./helpers.mjs"

const STATUS_PATH = "/duckchat/v1/status"

function streamingChat(response, message = "ok") {
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.write(sse({ action: "success", role: "assistant", message }))
  response.end(sse("[DONE]"))
}

function rejectingChallenge(response) {
  response.writeHead(418, { "content-type": "application/json" })
  response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_CHALLENGE" }))
}

test("buildChallengeHeader refuses to run the challenge and points to the browser", async () => {
  const source = "globalThis.challengeRan = true; (() => ({ client_hashes: [] }))()"
  await assert.rejects(
    () => buildChallengeHeader({ source }),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === CODES.needsHumanChallenge &&
      /Chrome/.test(error.message) &&
      /duck\.ai/.test(error.message),
  )
  assert.equal(globalThis.challengeRan, undefined, "the challenge must not be evaluated")
})

test("buildChallengeHeader ignores every argument and always asks the user to solve it", async () => {
  for (const argument of [undefined, "", { source: "" }, { source: "throw new Error('x')" }]) {
    await assert.rejects(
      () => buildChallengeHeader(argument),
      (error) => error.code === CODES.needsHumanChallenge,
    )
  }
})

test("the default chat path calls the chat endpoint and never the status endpoint", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === "/duckchat/v1/chat") {
      streamingChat(response)
      return
    }
    response.writeHead(404)
    response.end("no route")
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 200)
    assert.equal(textOfSSE((await collectSSE(response)).frames), "ok")
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1)
    assert.equal(upstream.countOf(STATUS_PATH), 0, "the status endpoint is never fetched")

    const chat = upstream.requests.find((entry) => entry.path === "/duckchat/v1/chat")
    assert.equal(chat.headers["x-vqd-hash-1"], undefined)
    assert.equal(chat.headers["content-type"], "application/json")
    assert.equal(chat.headers.accept, "text/event-stream")
    assert.equal(chat.headers["user-agent"], UA)
    assert.equal(chat.headers["sec-fetch-mode"], "cors")
    assert.deepEqual(Object.keys(chat.headers).filter((name) => name.startsWith("x-")), [])
  } finally {
    await upstream.close()
  }
})

test("a 418 ERR_CHALLENGE answers 502 needs_human_challenge without a retry", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === "/duckchat/v1/chat") {
      rejectingChallenge(response)
      return
    }
    response.writeHead(404)
    response.end("no route")
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    const payload = await response.json()
    assert.equal(payload.error.code, CODES.needsHumanChallenge)
    assert.match(payload.error.message, /人机验证/)
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1, "a challenge is not retried")
    assert.equal(upstream.countOf(STATUS_PATH), 0, "no challenge value is fetched")
  } finally {
    await upstream.close()
  }
})

test("a 418 ERR_BN_LIMIT is a client rejection and never a challenge", async () => {
  const { upstream, loader } = await mount((request, response, body, pathname) => {
    if (pathname === "/duckchat/v1/chat") {
      response.writeHead(418, { "content-type": "application/json" })
      response.end(JSON.stringify({ action: "error", status: 418, type: "ERR_BN_LIMIT", overrideCode: "d0d7" }))
      return
    }
    response.writeHead(404)
    response.end("no route")
  })

  try {
    const response = await chatCall(loader, { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, CODES.clientRejected)
    assert.equal(upstream.countOf("/duckchat/v1/chat"), 1)
    assert.equal(upstream.countOf(STATUS_PATH), 0)
  } finally {
    await upstream.close()
  }
})

test("the runtime never evaluates upstream JavaScript in node:vm", async () => {
  for (const relative of ["../src/upstream.mjs", "../index.mjs"]) {
    const text = await readFile(new URL(relative, import.meta.url), "utf8")
    assert.equal(/node:vm/.test(text), false, relative)
    assert.equal(/\bvm\./.test(text), false, relative)
    assert.equal(/runInNewContext|runInThisContext/.test(text), false, relative)
  }
})
