import vm from "node:vm"
import { createHash } from "node:crypto"
import {
  API_BASE,
  CHALLENGE_HEADER,
  CHALLENGE_STALE_MS,
  CHALLENGE_TIMEOUT_MS,
  CHAT_PATH,
  FE_VERSION,
  MODELS_PATH,
  SITE,
  STATUS_PATH,
  UA,
} from "./context.mjs"
import { ApiError, CODES, classifyUpstream, parseUpstreamBody } from "./errors.mjs"

function sha256Base64(text) {
  return createHash("sha256").update(String(text), "utf8").digest("base64")
}

function normaliseInnerHtml(html) {
  return String(html).replace(/<\/br\s*>/gi, "<br>")
}

function countTags(html) {
  const found = String(html).match(/<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?\/?>/g)
  return found ? found.length : 0
}

function createElementMock(tagName) {
  const element = { tagName: String(tagName ?? "").toUpperCase(), nodeType: 1, style: {} }
  let html = ""
  Object.defineProperty(element, "innerHTML", {
    get() {
      return html
    },
    set(value) {
      html = normaliseInnerHtml(value)
    },
    configurable: true,
  })
  element.querySelectorAll = (selector) => {
    const length = String(selector) === "*" ? countTags(html) : 0
    return { length, item: () => null, forEach: () => {} }
  }
  const layoutMetrics = [
    "offsetWidth",
    "offsetHeight",
    "scrollHeight",
    "scrollWidth",
    "clientWidth",
    "clientHeight",
    "offsetTop",
    "offsetLeft",
  ]
  for (const metric of layoutMetrics) {
    Object.defineProperty(element, metric, {
      get() {
        return 1
      },
      configurable: true,
    })
  }
  element.getBoundingClientRect = () => {
    const rect = { x: 0, y: 0, top: 0, left: 0, right: 1, bottom: 1, width: 1, height: 1 }
    rect.toJSON = () => rect
    return rect
  }
  Object.defineProperty(element, "textContent", {
    get() {
      return ""
    },
    set() {},
    configurable: true,
  })
  if (String(tagName).toLowerCase() === "iframe") {
    element.srcdoc = ""
    Object.defineProperty(element, "contentWindow", {
      get() {
        if (!element.srcdoc) return null
        return { self: {}, document: { body: { textContent: element.srcdoc } } }
      },
      configurable: true,
    })
  }
  return element
}

function createComputedStyleMock() {
  return {
    getPropertyValue(name) {
      if (name === "display") return "inline-block"
      if (name === "visibility") return "hidden"
      if (name === "position") return "absolute"
      return ""
    },
    display: "inline-block",
    visibility: "hidden",
    position: "absolute",
  }
}

function createChallengeScope({ userAgent }) {
  const body = {
    children: [],
    appendChild(element) {
      return element
    },
    removeChild(element) {
      return element
    },
  }
  const getComputedStyle = () => createComputedStyleMock()
  const documentMock = {
    createElement: createElementMock,
    body,
    documentElement: { clientWidth: 1280, clientHeight: 800, style: {} },
    visibilityState: "visible",
    hidden: false,
    getComputedStyle,
  }
  const navigatorMock = {
    userAgent,
    webdriver: false,
    language: "en-US",
    languages: ["en-US", "en"],
    platform: "Win32",
    hardwareConcurrency: 8,
  }
  const locationMock = { origin: SITE, href: `${SITE}/`, host: "duck.ai" }
  const topWindow = { location: locationMock }
  const windowMock = {
    top: topWindow,
    location: locationMock,
    document: documentMock,
    navigator: navigatorMock,
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    getComputedStyle,
  }
  windowMock.self = windowMock
  windowMock.window = windowMock
  const consoleMock = { log() {}, warn() {}, error() {}, info() {}, debug() {} }
  return {
    document: documentMock,
    navigator: navigatorMock,
    window: windowMock,
    self: windowMock,
    top: topWindow,
    location: locationMock,
    screen: { width: 1280, height: 800, availWidth: 1280, availHeight: 800 },
    getComputedStyle,
    performance: { now: () => Date.now() },
    requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0),
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    Symbol,
    Proxy,
    Reflect,
    Error,
    TypeError,
    RangeError,
    Math,
    Date,
    parseInt,
    parseFloat,
    isNaN,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: consoleMock,
  }
}

export async function runChallenge(source, { userAgent = UA, timeoutMs = CHALLENGE_TIMEOUT_MS } = {}) {
  const scope = createChallengeScope({ userAgent })
  let result
  try {
    result = await vm.runInNewContext(String(source) + "\n", scope, { timeout: timeoutMs })
  } catch (error) {
    throw new ApiError(`Duck.ai 的校验脚本执行失败：${error?.message ?? String(error)}`, {
      status: 429,
      code: CODES.rateLimited,
    })
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  return result
}

export async function buildChallengeHeader({
  source,
  userAgent = UA,
  timeoutMs = CHALLENGE_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const startedAt = now()
  const result = await runChallenge(source, { userAgent, timeoutMs })
  const clientHashes = Array.isArray(result?.client_hashes) ? result.client_hashes : null
  if (!clientHashes) {
    throw new ApiError("Duck.ai 的校验脚本没有返回 client_hashes，拒绝发送请求", {
      status: 429,
      code: CODES.rateLimited,
    })
  }
  const hashed = await Promise.all(clientHashes.map((value) => Promise.resolve(sha256Base64(String(value)))))
  const baseMeta = result?.meta && typeof result.meta === "object" ? result.meta : {}
  const payload = {
    ...result,
    client_hashes: hashed,
    meta: { ...baseMeta, origin: SITE, stack: "no-stack", duration: String(Math.max(0, now() - startedAt)) },
  }
  return { header: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"), payload }
}

function decodeBase64Text(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return ""
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return ""
  try {
    return Buffer.from(text, "base64").toString("utf8")
  } catch {
    return ""
  }
}

function looksLikeJavaScript(source) {
  const text = String(source ?? "").trimStart()
  return /^(\(|!function|async\b|function\b|void\b|var\b|let\b|const\b)/.test(text)
}

export function classifyChallengeValue(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return { kind: "empty" }
  const decoded = decodeBase64Text(raw)
  if (decoded) {
    const trimmed = decoded.trimStart()
    if (trimmed.startsWith("{")) {
      let payload = null
      try {
        payload = JSON.parse(trimmed)
      } catch {
        payload = null
      }
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        return { kind: "payload", header: raw, payload }
      }
    }
    if (looksLikeJavaScript(trimmed)) return { kind: "challenge", source: decoded }
  }
  return { kind: "payload", header: raw, payload: null }
}

function createState() {
  return { header: "", source: "", fetchedAt: 0 }
}

let challengeState = createState()

export function forgetChallenge() {
  challengeState = createState()
}

export function currentChallengeHeader() {
  return challengeState.header
}

export function adoptResponseChallenge(response) {
  const value = response?.headers?.get?.(CHALLENGE_HEADER) ?? ""
  if (!value) return false
  const classified = classifyChallengeValue(value)
  if (classified.kind === "payload") {
    challengeState = { header: classified.header, source: "", fetchedAt: Date.now() }
    return true
  }
  if (classified.kind === "challenge") {
    challengeState = { header: "", source: classified.source, fetchedAt: Date.now() }
    return true
  }
  return false
}

export async function requestChallengeValue({
  fetchImpl = fetch,
  baseUrl = API_BASE,
  userAgent = UA,
  signal,
} = {}) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}${STATUS_PATH}`, {
      method: "GET",
      headers: {
        "x-vqd-accept": "1",
        "user-agent": userAgent,
        accept: "*/*",
        "cache-control": "no-store",
      },
      signal,
    })
  } catch (error) {
    throw networkError(error)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    const mapped = classifyUpstream(response.status, text)
    throw new ApiError(mapped.message, {
      status: mapped.status,
      code: mapped.code,
      keepSignIn: mapped.keepSignIn === true,
    })
  }
  const value = response.headers.get(CHALLENGE_HEADER) ?? ""
  if (!value) {
    throw new ApiError("Duck.ai 的状态端点没有返回 x-vqd-hash-1 校验值", {
      status: 502,
      code: CODES.upstreamError,
    })
  }
  return classifyChallengeValue(value)
}

export async function ensureChallenge(settings = {}) {
  const { force = false, userAgent = UA, now = Date.now } = settings
  if (!force && challengeState.header && now() - challengeState.fetchedAt < CHALLENGE_STALE_MS) {
    return challengeState.header
  }
  if (!force && challengeState.source) {
    const built = await buildChallengeHeader({ source: challengeState.source, userAgent, now })
    challengeState = { header: built.header, source: "", fetchedAt: now() }
    return built.header
  }
  const classified = await requestChallengeValue(settings)
  if (classified.kind === "payload") {
    challengeState = { header: classified.header, source: "", fetchedAt: now() }
    return classified.header
  }
  if (classified.kind === "challenge") {
    const built = await buildChallengeHeader({ source: classified.source, userAgent, now })
    challengeState = { header: built.header, source: "", fetchedAt: now() }
    return built.header
  }
  throw new ApiError("Duck.ai 的状态端点没有给出可用的校验值", {
    status: 502,
    code: CODES.upstreamError,
  })
}

export function buildFeSignals({ startedAt = Date.now(), events = [], endedAt = 0 } = {}) {
  return Buffer.from(JSON.stringify({ start: startedAt, events, end: endedAt }), "utf8").toString("base64")
}

export function buildChatBody({ history, model, reasoningEffort = "none" }) {
  return {
    model: String(model ?? ""),
    messages: Array.isArray(history) ? history : [],
    canUseTools: false,
    reasoningEffort: String(reasoningEffort || "none"),
    canUseApproxLocation: null,
    canDelegateImageGeneration: null,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
    durableStream: false,
  }
}

export function buildChatHeaders({ challengeHeader, userAgent = UA, feVersion = FE_VERSION, signals }) {
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": userAgent,
    origin: SITE,
    referer: `${SITE}/`,
    "cache-control": "no-store",
    "x-fe-version": feVersion,
  }
  if (challengeHeader) headers[CHALLENGE_HEADER] = challengeHeader
  if (signals) headers["x-fe-signals"] = signals
  return headers
}

export function networkError(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return new ApiError(`等待 Duck.ai 上游超时：${error?.message ?? ""}`.trim(), {
      status: 504,
      code: CODES.upstreamTimeout,
    })
  }
  const cause = error?.cause?.code || error?.cause?.message || error?.code || error?.message || "网络错误"
  const proxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY
  const hint = proxy
    ? `（已使用代理 ${proxy}，请确认它可用）`
    : "（当前进程没有代理：duckduckgo.com 在部分网络需要代理，请在 magpie 设置里配置，或确认本地代理已启动）"
  return new ApiError(`连不上 Duck.ai 上游：${String(cause)}${hint}`, {
    status: 503,
    code: CODES.upstreamUnavailable,
  })
}

async function postChat({
  fetchImpl,
  baseUrl,
  userAgent,
  feVersion,
  challengeHeader,
  body,
  signals,
  signal,
}) {
  try {
    return await fetchImpl(`${baseUrl}${CHAT_PATH}`, {
      method: "POST",
      headers: buildChatHeaders({ challengeHeader, userAgent, feVersion, signals }),
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    throw networkError(error)
  }
}

async function requireStreamResponse(response) {
  if (!response.ok) return response
  const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase()
  if (contentType.includes("text/event-stream")) return response
  const text = await response.text().catch(() => "")
  const mapped = classifyUpstream(response.status, text)
  throw new ApiError(mapped.message, {
    status: mapped.status,
    code: mapped.code,
    keepSignIn: mapped.keepSignIn === true,
  })
}

export async function openChatStream({
  history,
  model,
  reasoningEffort = "none",
  signal,
  fetchImpl = fetch,
  baseUrl = API_BASE,
  userAgent = UA,
  feVersion = FE_VERSION,
  startedAt = Date.now(),
  challengeHeader,
} = {}) {
  const body = buildChatBody({ history, model, reasoningEffort })
  const signals = buildFeSignals({ startedAt })
  const settings = { fetchImpl, baseUrl, userAgent, feVersion, body, signals, signal }

  let challenge = challengeHeader || (await ensureChallenge({ fetchImpl, baseUrl, userAgent, signal }))
  let response = await postChat({ ...settings, challengeHeader: challenge })

  if (response.status === 418) {
    const text = await response.clone().text().catch(() => "")
    const mapped = parseUpstreamBody(text)
    if (mapped.type === "ERR_CHALLENGE" || /ERR_CHALLENGE/.test(text)) {
      challenge = await ensureChallenge({ fetchImpl, baseUrl, userAgent, signal, force: true })
      response = await postChat({ ...settings, challengeHeader: challenge })
    }
  }

  adoptResponseChallenge(response)
  return requireStreamResponse(response)
}

export async function listCatalogue({ fetchImpl = fetch, baseUrl = API_BASE, userAgent = UA, signal } = {}) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}${MODELS_PATH}`, {
      method: "GET",
      headers: { "user-agent": userAgent, accept: "application/json", "cache-control": "no-store" },
      signal,
    })
  } catch (error) {
    throw networkError(error)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    const mapped = classifyUpstream(response.status, text)
    throw new ApiError(mapped.message, { status: mapped.status, code: mapped.code })
  }
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError("Duck.ai 的模型目录不是合法 JSON", { status: 502, code: CODES.upstreamError })
  }
}
