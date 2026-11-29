import vm from "node:vm"
import { createHash, randomUUID } from "node:crypto"
import {
  API_BASE,
  CHALLENGE_ATTEMPTS,
  CHALLENGE_HEADER,
  CHALLENGE_TIMEOUT_MS,
  CHAT_BASE,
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

function tagNamesOf(html) {
  const found = String(html).match(/<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?\/?>/g)
  if (!found) return []
  return found.map((tag) => {
    const name = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag)?.[1] ?? "div"
    return name.toLowerCase()
  })
}

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, "")
}

class NodeList {
  constructor(items = []) {
    this.items = items
  }

  get length() {
    return this.items.length
  }

  item(index) {
    return this.items[index] ?? null
  }

  forEach(callback) {
    this.items.forEach((item, index) => callback(item, index))
  }

  entries() {
    return this.items.entries()
  }

  [Symbol.iterator]() {
    return this.items[Symbol.iterator]()
  }
}

class StyleDeclaration {
  constructor() {
    this.properties = {}
  }

  get cssText() {
    return Object.entries(this.properties)
      .map(([name, value]) => `${name}:${value};`)
      .join("")
  }

  set cssText(value) {
    this.properties = {}
    for (const declaration of String(value ?? "").split(";")) {
      const separator = declaration.indexOf(":")
      if (separator <= 0) continue
      const name = declaration.slice(0, separator).trim()
      const propertyValue = declaration.slice(separator + 1).trim()
      if (name) this.properties[name] = propertyValue
    }
  }

  getPropertyValue(name) {
    return this.properties[String(name)] ?? ""
  }

  setProperty(name, value) {
    this.properties[String(name)] = String(value)
  }

  removeProperty(name) {
    delete this.properties[String(name)]
  }
}

function styleValue(style, name) {
  if (style && typeof style.getPropertyValue === "function") {
    const value = style.getPropertyValue(name)
    if (value) return value
  }
  return style?.[name] ?? ""
}

class Element {
  constructor(tagName) {
    this.tagName = String(tagName ?? "").toUpperCase()
    this.nodeType = 1
    this.attributes = {}
    this.childNodes = []
    this.style = new StyleDeclaration()
    this.markup = ""
    this.text = ""
  }

  get id() {
    return this.attributes.id ?? ""
  }

  set id(value) {
    this.attributes.id = String(value)
  }

  get className() {
    return this.attributes.class ?? ""
  }

  set className(value) {
    this.attributes.class = String(value)
  }

  getAttribute(name) {
    return this.attributes[String(name)] ?? null
  }

  setAttribute(name, value) {
    this.attributes[String(name)] = String(value)
  }

  removeAttribute(name) {
    delete this.attributes[String(name)]
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, String(name))
  }

  get innerHTML() {
    return this.markup
  }

  set innerHTML(value) {
    this.markup = normaliseInnerHtml(value)
    this.childNodes = tagNamesOf(this.markup).map((tagName) => new Element(tagName))
  }

  get outerHTML() {
    return `<${this.tagName.toLowerCase()}>${this.markup}</${this.tagName.toLowerCase()}>`
  }

  get textContent() {
    return this.text || stripTags(this.markup)
  }

  set textContent(value) {
    this.text = String(value ?? "")
  }

  get innerText() {
    return this.textContent
  }

  set innerText(value) {
    this.text = String(value ?? "")
  }

  get children() {
    return new NodeList(this.childNodes)
  }

  get childElementCount() {
    return this.childNodes.length
  }

  get firstElementChild() {
    return this.childNodes[0] ?? null
  }

  get lastElementChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  appendChild(child) {
    this.childNodes.push(child)
    return child
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node)
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    return child
  }

  remove() {
    return undefined
  }

  insertBefore(child) {
    this.childNodes.unshift(child)
    return child
  }

  querySelectorAll(selector) {
    if (String(selector) === "*") return new NodeList(this.childNodes.slice())
    return new NodeList([])
  }

  querySelector() {
    return null
  }

  getElementsByTagName(tagName) {
    const wanted = String(tagName ?? "").toUpperCase()
    return new NodeList(this.childNodes.filter((child) => child.tagName === wanted))
  }

  addEventListener() {
    return undefined
  }

  removeEventListener() {
    return undefined
  }

  getBoundingClientRect() {
    const rect = { x: 0, y: 0, top: 0, left: 0, right: 1, bottom: 1, width: 1, height: 1 }
    rect.toJSON = () => rect
    return rect
  }

  get offsetWidth() {
    return 1
  }

  get offsetHeight() {
    return 1
  }

  get offsetTop() {
    return 0
  }

  get offsetLeft() {
    return 0
  }

  get offsetParent() {
    return null
  }

  get clientWidth() {
    return 1
  }

  get clientHeight() {
    return 1
  }

  get scrollWidth() {
    return 1
  }

  get scrollHeight() {
    return 1
  }
}

class HTMLElement extends Element {}

class HTMLDivElement extends HTMLElement {}

class HTMLSpanElement extends HTMLElement {}

class HTMLBodyElement extends HTMLElement {}

class HTMLIFrameElement extends HTMLElement {
  constructor(tagName = "iframe") {
    super(tagName)
    this.frameSource = ""
  }

  get src() {
    return this.attributes.src ?? ""
  }

  set src(value) {
    this.attributes.src = String(value)
    this.frameSource = String(value)
  }

  get srcdoc() {
    return this.attributes.srcdoc ?? ""
  }

  set srcdoc(value) {
    this.attributes.srcdoc = String(value)
    this.frameSource = String(value)
  }

  get contentWindow() {
    if (!this.frameSource) return null
    const frameDocument = new Document()
    frameDocument.body = new HTMLBodyElement("body")
    frameDocument.body.textContent = this.frameSource
    return {
      self: {},
      document: frameDocument,
      location: { href: "about:srcdoc", origin: "null" },
      getComputedStyle: createComputedStyleReader(),
    }
  }

  get contentDocument() {
    const frameWindow = this.contentWindow
    return frameWindow ? frameWindow.document : null
  }
}

class Document {
  constructor() {
    this.nodeType = 9
    this.documentElement = new HTMLElement("html")
    this.body = new HTMLBodyElement("body")
    this.hidden = false
    this.visibilityState = "visible"
    this.frameElement = null
  }

  createElement(tagName) {
    const name = String(tagName ?? "").toLowerCase()
    if (name === "iframe") return new HTMLIFrameElement()
    if (name === "div") return new HTMLDivElement("div")
    if (name === "span") return new HTMLSpanElement("span")
    return new HTMLElement(name)
  }

  createTextNode(text) {
    const node = new Element("#text")
    node.text = String(text ?? "")
    return node
  }

  querySelector(selector) {
    return this.selectorLookup(String(selector))
  }

  querySelectorAll(selector) {
    const match = this.selectorLookup(String(selector))
    return new NodeList(match ? [match] : [])
  }

  getElementById(id) {
    return this.selectorLookup(`#${String(id)}`)
  }

  getElementsByTagName(tagName) {
    const wanted = String(tagName ?? "").toUpperCase()
    const matches = this.body.childNodes.filter((child) => child.tagName === wanted)
    return new NodeList(matches)
  }

  selectorLookup(selector) {
    if (selector === "#jsa") return this.frameElement
    if (selector === "html") return this.documentElement
    if (selector === "body") return this.body
    return null
  }

  addEventListener() {
    return undefined
  }

  removeEventListener() {
    return undefined
  }

  get cookie() {
    return ""
  }

  get readyState() {
    return "complete"
  }
}

function createComputedStyleReader() {
  const readProperty = (name) => {
    if (name === "display") return "inline-block"
    if (name === "visibility") return "hidden"
    if (name === "position") return "absolute"
    return ""
  }
  return {
    getPropertyValue(name) {
      return readProperty(String(name))
    },
    display: "inline-block",
    visibility: "hidden",
    position: "absolute",
  }
}

class Window {
  constructor() {
    this.nodeType = undefined
  }

  get [Symbol.toStringTag]() {
    return "Window"
  }
}

function createTopWindow({ source, userAgent }) {
  const topDocument = new Document()
  const challengeFrame = new HTMLIFrameElement()
  challengeFrame.id = "jsa"
  challengeFrame.setAttribute("id", "jsa")
  challengeFrame.srcdoc = source
  topDocument.frameElement = challengeFrame
  topDocument.body.appendChild(challengeFrame)
  const location = { origin: SITE, href: `${SITE}/`, host: "duck.ai", protocol: "https:" }
  const topWindow = new Window()
  topWindow.document = topDocument
  topWindow.location = location
  topWindow.navigator = { userAgent, webdriver: false, language: "en-US", languages: ["en-US", "en"] }
  topWindow.innerWidth = 1280
  topWindow.innerHeight = 800
  topWindow.devicePixelRatio = 1
  topWindow.name = ""
  topWindow.closed = false
  topWindow.self = topWindow
  topWindow.window = topWindow
  topWindow.parent = topWindow
  topWindow.length = 1
  topWindow.frames = [topWindow]
  return { topWindow, topDocument, location }
}

function createChallengeScope({ userAgent, source }) {
  const location = { origin: SITE, href: `${SITE}/`, host: "duck.ai", protocol: "https:" }
  const { topWindow, topDocument } = createTopWindow({ source, userAgent })
  const documentMock = new Document()
  documentMock.frameElement = topDocument.frameElement
  const navigatorMock = {
    userAgent,
    webdriver: false,
    language: "en-US",
    languages: ["en-US", "en"],
    platform: "Win32",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    vendor: "Google Inc.",
    cookieEnabled: true,
    onLine: true,
    plugins: new NodeList([]),
    mimeTypes: new NodeList([]),
  }
  topWindow.navigator = navigatorMock
  const getComputedStyle = (element) => {
    const reader = createComputedStyleReader()
    return {
      ...reader,
      getPropertyValue(name) {
        const declared = element && element.style ? styleValue(element.style, String(name)) : ""
        return declared || reader.getPropertyValue(name)
      },
      display: element && element.style ? styleValue(element.style, "display") || "inline-block" : "inline-block",
      visibility: "hidden",
      position: "absolute",
    }
  }
  const windowMock = topWindow
  windowMock.document = documentMock
  windowMock.location = location
  windowMock.getComputedStyle = getComputedStyle
  windowMock.self = windowMock
  windowMock.window = windowMock
  windowMock.top = topWindow
  windowMock.parent = topWindow
  windowMock.setTimeout = setTimeout
  windowMock.clearTimeout = clearTimeout
  const consoleMock = { log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {} }
  const scope = {
    window: windowMock,
    self: windowMock,
    top: topWindow,
    parent: topWindow,
    document: documentMock,
    navigator: navigatorMock,
    location,
    screen: { width: 1280, height: 800, availWidth: 1280, availHeight: 800, colorDepth: 24 },
    getComputedStyle,
    performance: { now: () => Date.now(), timeOrigin: Date.now() },
    requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (handle) => clearTimeout(handle),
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
    isFinite,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: consoleMock,
    Element,
    HTMLElement,
    HTMLDivElement,
    HTMLSpanElement,
    HTMLBodyElement,
    HTMLIFrameElement,
    NodeList,
    Document,
    Window,
  }
  for (const [name, value] of Object.entries(scope)) {
    if (!(name in windowMock)) windowMock[name] = value
    if (!(name in topWindow)) topWindow[name] = value
  }
  documentMock.defaultView = windowMock
  topDocument.defaultView = topWindow
  return scope
}

export async function runChallenge(source, { userAgent = UA, timeoutMs = CHALLENGE_TIMEOUT_MS } = {}) {
  const scope = createChallengeScope({ userAgent, source })
  let result
  try {
    result = await vm.runInNewContext(String(source) + "\n", scope, { timeout: timeoutMs })
  } catch (error) {
    throw new ApiError(`Duck.ai 的校验脚本执行失败：${error?.message ?? String(error)}`, {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "challenge",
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
    throw new ApiError("Duck.ai 的校验脚本没有返回 client_hashes", {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "challenge",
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

let rotatedChallengeHeader = ""

export function forgetChallenge() {
  rotatedChallengeHeader = ""
}

export function currentChallengeHeader() {
  return rotatedChallengeHeader
}

export function adoptResponseChallenge(response) {
  const value = response?.headers?.get?.(CHALLENGE_HEADER) ?? ""
  if (!value) return false
  const classified = classifyChallengeValue(value)
  if (classified.kind === "payload") {
    rotatedChallengeHeader = classified.header
    return true
  }
  if (classified.kind === "challenge") {
    rotatedChallengeHeader = ""
    return false
  }
  return false
}

export async function requestChallengeValue({
  fetchImpl = fetch,
  statusBase = API_BASE,
  userAgent = UA,
  signal,
} = {}) {
  let response
  try {
    response = await fetchImpl(`${statusBase}${STATUS_PATH}`, {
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

export async function buildFreshChallenge({
  fetchImpl = fetch,
  statusBase = API_BASE,
  userAgent = UA,
  signal,
  attempts = CHALLENGE_ATTEMPTS,
  now = Date.now,
} = {}) {
  let lastError = null
  const total = Math.max(1, Number(attempts) || 1)
  for (let attempt = 0; attempt < total; attempt += 1) {
    let classified
    try {
      classified = await requestChallengeValue({ fetchImpl, statusBase, userAgent, signal })
    } catch (error) {
      lastError = error
      continue
    }
    if (classified.kind === "payload") return classified.header
    if (classified.kind !== "challenge") {
      lastError = new ApiError("Duck.ai 的状态端点没有给出可用的校验值", {
        status: 502,
        code: CODES.upstreamError,
      })
      continue
    }
    try {
      const built = await buildChallengeHeader({ source: classified.source, userAgent, now })
      return built.header
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof ApiError
    ? lastError
    : new ApiError("Duck.ai 的校验值取不到", { status: 429, code: CODES.rateLimited, retryHint: "challenge" })
}

export function buildFeSignals({ startedAt = Date.now(), events = [], endedAt = 0 } = {}) {
  const trimmedEvents = Array.isArray(events) ? events.slice(0, 50) : []
  return Buffer.from(
    JSON.stringify({ start: startedAt, events: trimmedEvents, end: endedAt }),
    "utf8",
  ).toString("base64")
}

const FE_VERSION_ATTRIBUTE_PATTERN =
  /data-version-tag="([^"]+)"[\s\S]{0,240}?data-version-sha="([^"]+)"/

const FE_VERSION_TTL_MS = 86_400_000

let discoveredFeVersion = ""

let discoveredFeVersionAt = 0

let feVersionDiscoveryFailed = false

export function forgetFeVersion() {
  discoveredFeVersion = ""
  discoveredFeVersionAt = 0
  feVersionDiscoveryFailed = false
}

export async function resolveFeVersion({
  fetchImpl = fetch,
  siteBase = SITE,
  userAgent = UA,
  signal,
  now = Date.now,
} = {}) {
  if (discoveredFeVersion && now() - discoveredFeVersionAt < FE_VERSION_TTL_MS) return discoveredFeVersion
  if (feVersionDiscoveryFailed) return FE_VERSION
  const timeout = AbortSignal.timeout(8_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(`${siteBase}/`, {
      method: "GET",
      headers: { "user-agent": userAgent, accept: "text/html" },
      signal: combined,
    })
  } catch {
    feVersionDiscoveryFailed = true
    return FE_VERSION
  }
  if (!response.ok) {
    feVersionDiscoveryFailed = true
    return FE_VERSION
  }
  const html = await response.text().catch(() => "")
  const found = FE_VERSION_ATTRIBUTE_PATTERN.exec(html)
  if (!found) {
    feVersionDiscoveryFailed = true
    return FE_VERSION
  }
  discoveredFeVersion = `${found[1]}-${found[2]}`
  discoveredFeVersionAt = now()
  return discoveredFeVersion
}

export function buildChatBody({ history, model, reasoningEffort = "none", image = false }) {
  const body = {
    model: String(model ?? ""),
    messages: Array.isArray(history) ? history : [],
    canUseTools: image === true,
    reasoningEffort: String(reasoningEffort || "none"),
    canUseApproxLocation: null,
    canDelegateImageGeneration: image === true ? true : null,
    canUseWebSearch: false,
    canUploadFiles: false,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
  }
  if (image === true) body.metadata = { toolChoice: { GenerateImage: true } }
  return body
}

export function buildChatHeaders({
  challengeHeader,
  userAgent = UA,
  feVersion = FE_VERSION,
  signals,
  responseId,
}) {
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": userAgent,
    origin: SITE,
    referer: `${SITE}/`,
    "cache-control": "no-store",
    "x-fe-version": feVersion,
    "x-duckai-consent-purposes": "user-location,image-generation,web-search",
    "x-duckai-tool-approval": "web-search",
    "x-duckai-continuation": "resubmit-context",
    "x-duckai-response-id": String(responseId || randomUUID()),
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
  chatBase,
  userAgent,
  feVersion,
  challengeHeader,
  body,
  signals,
  responseId,
  signal,
}) {
  try {
    return await fetchImpl(`${chatBase}${CHAT_PATH}`, {
      method: "POST",
      headers: buildChatHeaders({ challengeHeader, userAgent, feVersion, signals, responseId }),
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
    retryHint: mapped.retryHint,
  })
}

function errorFromResponseBody(status, text) {
  const body = parseUpstreamBody(text)
  const mapped = classifyUpstream(body.status || status, text)
  return new ApiError(mapped.message, {
    status: mapped.status,
    code: mapped.code,
    keepSignIn: mapped.keepSignIn === true,
    retryHint: mapped.retryHint,
  })
}

export async function openChatStream({
  history,
  model,
  reasoningEffort = "none",
  image = false,
  signal,
  fetchImpl = fetch,
  statusBase = API_BASE,
  chatBase = CHAT_BASE,
  siteBase = SITE,
  userAgent = UA,
  feVersion = "",
  discoverFeVersion = false,
  startedAt = Date.now(),
  challengeHeader,
} = {}) {
  const body = buildChatBody({ history, model, reasoningEffort, image })
  const signals = buildFeSignals({ startedAt })
  const responseId = randomUUID()
  const effectiveFeVersion =
    feVersion ||
    (discoverFeVersion ? await resolveFeVersion({ fetchImpl, siteBase, userAgent, signal }) : FE_VERSION)

  const rotated = challengeHeader ?? rotatedChallengeHeader
  rotatedChallengeHeader = ""
  const challenge =
    rotated || (await buildFreshChallenge({ fetchImpl, statusBase, userAgent, signal }))

  const settings = {
    fetchImpl,
    chatBase,
    userAgent,
    feVersion: effectiveFeVersion,
    body,
    signals,
    responseId,
    signal,
  }
  let response = await postChat({ ...settings, challengeHeader: challenge })

  if (response.status === 418 || response.status === 403) {
    const text = await response.clone().text().catch(() => "")
    const mapped = parseUpstreamBody(text)
    if (mapped.type === "ERR_CHALLENGE") {
      const freshChallenge = await buildFreshChallenge({
        fetchImpl,
        statusBase,
        userAgent,
        signal,
        attempts: 1,
      })
      response = await postChat({ ...settings, challengeHeader: freshChallenge })
    }
  }

  if (response.status === 409) {
    const text = await response.clone().text().catch(() => "")
    const mapped = parseUpstreamBody(text)
    if (mapped.json?.action === "continuation-restart-required") {
      throw new ApiError(
        `Duck.ai 要求重启这次续流（reason=${String(mapped.json.reason ?? "unknown")}）；本插件不带 durableStream，请重新发一条消息`,
        { status: 502, code: CODES.upstreamError },
      )
    }
  }

  adoptResponseChallenge(response)
  return requireStreamResponse(response)
}

export async function listCatalogue({
  fetchImpl = fetch,
  statusBase = API_BASE,
  userAgent = UA,
  signal,
} = {}) {
  let response
  try {
    response = await fetchImpl(`${statusBase}${MODELS_PATH}`, {
      method: "GET",
      headers: { "user-agent": userAgent, accept: "application/json", "cache-control": "no-store" },
      signal,
    })
  } catch (error) {
    throw networkError(error)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw errorFromResponseBody(response.status, text)
  }
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError("Duck.ai 的模型目录不是合法 JSON", { status: 502, code: CODES.upstreamError })
  }
}
