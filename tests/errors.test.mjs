import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ApiError,
  CODES,
  asApiError,
  classifyUpstream,
  errorFrame,
  errorFromFrame,
  errorResponse,
  imageFailureError,
  looksLikeErrorJson,
  parseUpstreamBody,
} from "../src/errors.mjs"

const DOCUMENTED_CODES = {
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  clientRejected: "upstream_client_rejected",
  countryNotSupported: "upstream_country_not_supported",
  needsHumanChallenge: "needs_human_challenge",
  signInRequired: "sign_in_required",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
}

const upstreamError = (type, extra = {}) => JSON.stringify({ action: "error", type, ...extra })

test("the error vocabulary matches the documented table, code by code", () => {
  for (const [key, value] of Object.entries(DOCUMENTED_CODES)) {
    assert.equal(CODES[key], value, `${key} must stay ${value}`)
  }
  for (const key of Object.keys(CODES)) {
    assert.ok(key in DOCUMENTED_CODES, `CODES.${key} is new: document it here and in ERROR-CODES.md`)
  }
})

test("418 ERR_BN_LIMIT is a client/network rejection, never a rate limit", () => {
  for (const overrideCode of ["d0d7", "8e04", "9fb9", "80a6"]) {
    const mapped = classifyUpstream(418, upstreamError("ERR_BN_LIMIT", { status: 418, overrideCode }))
    assert.equal(mapped.status, 502, overrideCode)
    assert.equal(mapped.code, CODES.clientRejected, overrideCode)
    assert.notEqual(mapped.code, CODES.rateLimited)
    assert.equal(mapped.retryHint, "client-rejected")
    assert.match(mapped.message, new RegExp(overrideCode))
    assert.match(mapped.message, /不是额度问题/)
    assert.match(mapped.message, /不是限流/)
  }
})

test("the client-shape override codes name the client, the others name the network", () => {
  for (const overrideCode of ["9fb9", "80a6"]) {
    assert.match(classifyUpstream(418, upstreamError("ERR_BN_LIMIT", { overrideCode })).message, /UA/)
  }
  const network = classifyUpstream(418, upstreamError("ERR_BN_LIMIT", { overrideCode: "d0d7" }))
  assert.match(network.message, /网络/)
  assert.match(network.message, /trust\.mjs/, "the fix has to name the trust tool")
  assert.equal(network.code, CODES.clientRejected)
})

test("418 ERR_CHALLENGE is a human challenge, not a rate limit", () => {
  const mapped = classifyUpstream(418, upstreamError("ERR_CHALLENGE", { status: 418 }))
  assert.equal(mapped.status, 502)
  assert.equal(mapped.code, CODES.needsHumanChallenge)
  assert.notEqual(mapped.code, CODES.rateLimited)
  assert.notEqual(mapped.status, 429)
  assert.equal(mapped.retryHint, undefined, "a challenge is not something the backoff ladder can fix")
  assert.match(mapped.message, /人机验证/)
  assert.match(mapped.message, /按出口网络\/IP/, "the trust is per network, not per account")
  assert.match(mapped.message, /cookie/)
  assert.match(mapped.message, /代理节点/, "switching nodes must be named as the way to lose the window")
})

test("a bare 418 is treated as a human challenge, a bare 429 as a rate limit", () => {
  const bare418 = classifyUpstream(418, "<html>blocked</html>")
  assert.equal(bare418.status, 502)
  assert.equal(bare418.code, CODES.needsHumanChallenge)

  const bare429 = classifyUpstream(429, "")
  assert.equal(bare429.status, 429)
  assert.equal(bare429.code, CODES.rateLimited)
})

test("input-limit errors answer 400", () => {
  for (const type of ["ERR_INPUT_LIMIT", "ERR_SELECTION_INPUT_LIMIT"]) {
    const mapped = classifyUpstream(413, upstreamError(type))
    assert.equal(mapped.status, 400, type)
    assert.equal(mapped.code, CODES.invalidRequest, type)
  }
})

test("every rate-limit shape shares the 429 ladder", () => {
  for (const type of [
    "ERR_RATE_LIMIT",
    "ERR_USER_LIMIT",
    "ERR_SERVICE_LIMIT",
    "ERR_OUTPUT_LIMIT",
    "ERR_CONVERSATION_LIMIT",
    "ERR_ACCOUNT_LIMIT",
    "ERR_VOICE_LIMIT",
  ]) {
    const mapped = classifyUpstream(429, upstreamError(type))
    assert.equal(mapped.status, 429, type)
    assert.equal(mapped.code, CODES.rateLimited, type)
    assert.equal(mapped.retryHint, "rate-limited", type)
  }
  const bare = classifyUpstream(429, "")
  assert.equal(bare.status, 429)
  assert.equal(bare.retryHint, "rate-limited")
})

test("a removed model answers 404 without asking the user to sign in", () => {
  for (const type of ["ERR_MODEL_REMOVED", "ERR_MODEL_NOT_FOUND"]) {
    const mapped = classifyUpstream(418, upstreamError(type))
    assert.equal(mapped.status, 404, type)
    assert.equal(mapped.code, CODES.modelNotFound, type)
    assert.notEqual(mapped.keepSignIn, true)
  }
})

test("a blocked country answers 403 and is not a sign-in problem", () => {
  const mapped = classifyUpstream(403, upstreamError("ERR_COUNTRY_NOT_SUPPORTED"))
  assert.equal(mapped.status, 403)
  assert.equal(mapped.code, CODES.countryNotSupported)
  assert.notEqual(mapped.code, CODES.signInRequired)
  assert.notEqual(mapped.keepSignIn, true, "a region restriction must not ask for a sign-in")
  assert.match(mapped.message, /地区/)
  assert.match(mapped.message, /不是登录问题/)
})

test("refusals and bad requests answer 400", () => {
  for (const type of ["ERR_REFUSAL", "ERR_MODERATION_FLAG", "ERR_MODERATION_UNAVAILABLE", "ERR_BAD_REQUEST"]) {
    const mapped = classifyUpstream(400, upstreamError(type))
    assert.equal(mapped.status, 400, type)
    assert.equal(mapped.code, CODES.invalidRequest, type)
  }
})

test("an upstream that produced nothing usable answers 503", () => {
  for (const type of ["ERR_UNKNOWN", "ERR_UPSTREAM", "ERR_SERVICE_UNAVAILABLE", "ERR_SERVICE_OFFLINE", "ERR_EMPTY_RESPONSE", "ERR_RESPONSE_PARSING"]) {
    const mapped = classifyUpstream(500, upstreamError(type))
    assert.equal(mapped.status, 503, type)
    assert.equal(mapped.code, CODES.upstreamUnavailable, type)
    assert.equal(mapped.retryHint, "upstream", type)
  }
})

test("image errors map onto the existing vocabulary", () => {
  const limited = classifyUpstream(429, upstreamError("ERR_IMAGE_GENERATION_LIMIT"))
  assert.equal(limited.status, 429)
  assert.equal(limited.code, CODES.rateLimited)
  assert.equal(limited.retryHint, "rate-limited")

  const broken = classifyUpstream(502, upstreamError("ERR_IMAGE_PROCESSING"))
  assert.equal(broken.status, 502)
  assert.equal(broken.code, CODES.upstreamError)
})

test("status-only mapping: 4xx groups and the 5xx tail", () => {
  for (const status of [401, 403]) {
    const mapped = classifyUpstream(status, "nope")
    assert.equal(mapped.status, 403, String(status))
    assert.equal(mapped.code, CODES.signInRequired)
    assert.equal(mapped.keepSignIn, true)
  }
  for (const status of [400, 413]) {
    assert.equal(classifyUpstream(status, "").status, 400, String(status))
    assert.equal(classifyUpstream(status, "").code, CODES.invalidRequest)
  }
  assert.equal(classifyUpstream(404, "").status, 404)
  assert.equal(classifyUpstream(404, "").code, CODES.modelNotFound)
  for (const status of [500, 502, 503, 504]) {
    assert.equal(classifyUpstream(status, "<html>busy</html>").status, 503, String(status))
  }
  assert.equal(classifyUpstream(402, "").status, 502)
  assert.equal(classifyUpstream(402, "").code, CODES.upstreamError)
})

test("parseUpstreamBody reads type, overrideCode, nested messages and plain text", () => {
  const typed = parseUpstreamBody(upstreamError("ERR_BN_LIMIT", { overrideCode: "d0d7" }))
  assert.equal(typed.type, "ERR_BN_LIMIT")
  assert.equal(typed.overrideCode, "d0d7")
  assert.ok(typed.json)

  const nested = parseUpstreamBody('{"error":{"message":"boom","code":"E1"}}')
  assert.equal(nested.message, "boom")
  assert.equal(nested.code, "E1")

  const html = parseUpstreamBody("<html>oops</html>")
  assert.equal(html.message, "<html>oops</html>")
  assert.equal(html.json, null)

  const empty = parseUpstreamBody("")
  assert.equal(empty.raw, "")
  assert.equal(empty.type, "")

  const retriable = parseUpstreamBody('{"retriable":false,"status":418}')
  assert.equal(retriable.retriable, false)
  assert.equal(retriable.status, 418)
})

test("looksLikeErrorJson never mistakes an answer for an error", () => {
  assert.equal(looksLikeErrorJson(upstreamError("ERR_INPUT_LIMIT"))?.status, 400)
  assert.equal(looksLikeErrorJson('{"action":"error","status":418,"type":"ERR_BN_LIMIT"}')?.code, CODES.clientRejected)
  assert.equal(looksLikeErrorJson('{"name":"Alice","age":30}'), null)
  assert.equal(looksLikeErrorJson('{"total":42}'), null)
  assert.equal(looksLikeErrorJson("{ not json"), null)
  assert.equal(looksLikeErrorJson("plain text"), null)
  assert.equal(looksLikeErrorJson(""), null)
})

test("errorResponse carries the OpenAI error envelope and the sign-in hint", async () => {
  const response = errorResponse(404, CODES.modelNotFound, "no such model")
  assert.equal(response.status, 404)
  assert.equal(response.headers.get("x-magpie-sign-in"), null)
  assert.deepEqual(await response.json(), {
    error: { message: "no such model", type: "not_found_error", code: CODES.modelNotFound, status: 404 },
  })

  for (const status of [401, 403]) {
    const kept = errorResponse(status, CODES.signInRequired, "keep")
    assert.equal(kept.headers.get("x-magpie-sign-in"), "kept", String(status))
  }

  const region = errorResponse(403, CODES.countryNotSupported, "not available here")
  assert.equal(region.status, 403)
  assert.equal(region.headers.get("x-magpie-sign-in"), null, "a region restriction must not mark the account")

  const custom = errorResponse(403, CODES.signInRequired, "x", { "x-magpie-sign-in": "kept" })
  assert.equal(custom.headers.get("x-magpie-sign-in"), "kept")
})

test("errorFrame is a single data frame with the mapped code and status", () => {
  const frame = errorFrame(new ApiError("boom", { status: 503, code: CODES.upstreamUnavailable }))
  assert.match(frame, /^data: /)
  assert.ok(frame.endsWith("\n\n"))
  const payload = JSON.parse(frame.slice(6))
  assert.equal(payload.error.status, 503)
  assert.equal(payload.error.code, CODES.upstreamUnavailable)
  assert.equal(payload.error.type, "upstream_error")

  const clarified = JSON.parse(errorFrame(new Error("plain")).slice(6))
  assert.equal(clarified.error.status, 502)
  assert.equal(clarified.error.code, CODES.internalError)
  assert.equal(JSON.parse(errorFrame(new ApiError("fallen", { status: 503 })).slice(6)).error.code, CODES.upstreamUnavailable)
})

test("errorFromFrame maps a frame body to an ApiError", () => {
  const removed = errorFromFrame({ action: "error", status: 418, type: "ERR_MODEL_REMOVED" })
  assert.equal(removed.status, 404)
  assert.equal(removed.code, CODES.modelNotFound)

  const limited = errorFromFrame({ type: "ERR_BN_LIMIT", overrideCode: "8e04" })
  assert.equal(limited.status, 502)
  assert.equal(limited.code, CODES.clientRejected)
  assert.equal(limited.retryHint, "client-rejected")
})

test("asApiError: timeouts, unknown failures, and pass-through", () => {
  const abort = asApiError(Object.assign(new Error("aborted"), { name: "AbortError" }))
  assert.equal(abort.status, 504)
  assert.equal(abort.code, CODES.upstreamTimeout)

  const timeout = asApiError(Object.assign(new Error("slow"), { name: "TimeoutError" }))
  assert.equal(timeout.status, 504)

  const bug = asApiError(new TypeError("x is not a function"))
  assert.equal(bug.status, 502)
  assert.equal(bug.code, CODES.internalError)
  assert.equal(bug.internal, true)

  const same = new ApiError("kept", { status: 400 })
  assert.equal(asApiError(same), same)

  const upstreamish = asApiError(Object.assign(new Error("gone"), { status: 404, code: CODES.modelNotFound }))
  assert.equal(upstreamish.status, 404)
  assert.equal(upstreamish.code, CODES.modelNotFound)

  const unknownCode = asApiError(Object.assign(new Error("odd"), { status: 500, code: "not_in_the_table" }))
  assert.equal(unknownCode.status, 500)
  assert.equal(unknownCode.code, "")
})

test("imageFailureError picks the right status for each image failure", () => {
  assert.equal(imageFailureError("image_generation_limit").status, 429)
  assert.equal(imageFailureError("image_generation_limit").code, CODES.rateLimited)
  assert.equal(imageFailureError("ERR_IMAGE_PROCESSING").status, 502)
  assert.equal(imageFailureError("something else").status, 502)
  assert.equal(imageFailureError("something else").code, CODES.upstreamError)
  assert.match(imageFailureError("").message, /没有给出原因/)
})
