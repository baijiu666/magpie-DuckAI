import { randomUUID } from "node:crypto"
import {
  API_BASE,
  BASE,
  CATALOGUE_TIMEOUT_MS,
  CHAT_BASE,
  CHAT_TIMEOUT_MS,
  CLIENT_REJECTED_FLOOR_MS,
  UA,
  ICON,
  IMAGE_MODEL_ID,
  MINIMUM_GAP_MS,
  PROVIDER,
  PROVIDER_NAME,
  RATE_LIMIT_BASE_MS,
  RATE_LIMIT_CAP_MS,
  SDK,
  SESSION_HEADER,
} from "./src/context.mjs"
import { CODES, asApiError, classifyUpstream, errorResponse } from "./src/errors.mjs"
import {
  adoptLiveCatalogue,
  allChatModelIds,
  allModelIds,
  catalogueIsStale,
  grantedEfforts,
  isImageOnly,
  modelSupportsImage,
  providerModelTable,
  resolveModel,
  staticModelTable,
} from "./src/models.mjs"
import { buildHistory } from "./src/history.mjs"
import { imageHistoryOf, imageResponseBody, imageTurnOptions, readImageRequest } from "./src/images.mjs"
import { currentUserAgent } from "./src/identity.mjs"
import { listCatalogue, openChatStream } from "./src/upstream.mjs"
import { collectFrames, collectImage, completionOf, sseResponse, streamFramesToOpenAI, textChunks } from "./src/relay.mjs"
import { buildUsageFor } from "./src/usage.mjs"
import { createThrottle } from "./src/throttle.mjs"

const ANONYMOUS_UID = "duckai-anon"
const ANONYMOUS_ACCESS = "anonymous"
const ANONYMOUS_ACCOUNT_LABEL = "免登录匿名通道"
const NO_EXPIRY = 0

const EFFORT_RANK = Object.freeze({ none: 0, low: 1, medium: 2, high: 3 })

let sharedRequestGate = createThrottle({ minimumGapMs: MINIMUM_GAP_MS })

const sessionStarts = new Map()

function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input?.url) return String(input.url)
  return ""
}

async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") return await new Response(body).text()
  if (body && typeof body.text === "function") return await body.text()
  if (input instanceof Request) return await input.text()
  return ""
}

function headerValueOf(headers, name) {
  if (!headers) return ""
  if (typeof headers.get === "function") return String(headers.get(name) ?? "")
  if (Array.isArray(headers)) {
    const found = headers.find((pair) => String(pair?.[0] ?? "").toLowerCase() === name)
    return found ? String(found[1] ?? "") : ""
  }
  const found = Object.entries(headers).find(([key]) => String(key).toLowerCase() === name)
  return found ? String(found[1] ?? "") : ""
}

function sessionIdOf(input, init) {
  const fromInit = headerValueOf(init?.headers, SESSION_HEADER)
  if (fromInit) return fromInit
  if (input instanceof Request) return headerValueOf(input.headers, SESSION_HEADER)
  return ""
}

function sessionStartedAt(sessionId) {
  const key = String(sessionId ?? "")
  const now = Date.now()
  if (!key) return now
  const started = sessionStarts.get(key)
  if (started) return started
  sessionStarts.set(key, now)
  if (sessionStarts.size > 64) sessionStarts.delete(sessionStarts.keys().next().value)
  return now
}

function highestEffortOf(efforts) {
  let best = "none"
  for (const effort of efforts) {
    if ((EFFORT_RANK[effort] ?? 0) > (EFFORT_RANK[best] ?? 0)) best = effort
  }
  return best
}

function reasoningEffortFor(model, optionOn) {
  const granted = grantedEfforts(model)
  if (granted.length === 0) return ""
  const quickEffort = granted.includes("none") ? "none" : granted[0]
  if (!optionOn("reasoning_mode")) return quickEffort
  const reasoningChoices = granted.filter((effort) => effort !== "none")
  if (reasoningChoices.length === 0) return quickEffort
  if (optionOn("reasoning_medium") && granted.includes("medium")) return "medium"
  return highestEffortOf(reasoningChoices)
}

function modelsResponse() {
  const data = Object.values(providerModelTable()).map((model) => ({
    id: model.id,
    object: "model",
    created: 0,
    owned_by: PROVIDER,
    name: model.name,
  }))
  return new Response(JSON.stringify({ object: "list", data }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

async function relayChat({
  body,
  signal,
  fetchImpl,
  statusBase,
  chatBase,
  jsa,
  userAgent,
  sessionId,
  optionOn,
}) {
  const wantsStream = body?.stream !== false
  const includeUsage = body?.stream_options?.include_usage === true
  const rawModel = body?.model
  const model = resolveModel(rawModel)
  if (!model) {
    return errorResponse(
      404,
      CODES.modelNotFound,
      `Duck.ai 没有这个模型：${String(rawModel ?? "(空)")}。可选：${allModelIds().join("、")}`,
    )
  }

  if (isImageOnly(model)) {
    return errorResponse(
      400,
      CODES.invalidRequest,
      `模型 ${String(rawModel ?? model.id)} 只做图像生成，聊天接口没有图像出口。请发 POST /v1/images/generations（body 例：{"model":"${IMAGE_MODEL_ID}","prompt":"画一只鸭子","n":1}）。聊天可用模型：${allChatModelIds().join("、")}`,
    )
  }

  const { history, characters } = buildHistory(body?.messages)
  if (history.length === 0) {
    return errorResponse(400, CODES.invalidRequest, "请求里没有任何可发送的内容（messages 全为空）")
  }

  const reasoningEffort = reasoningEffortFor(model, optionOn)

  let upstreamResponse
  try {
    await sharedRequestGate()
    upstreamResponse = await openChatStream({
      history,
      model: model.id,
      reasoningEffort,
      signal,
      fetchImpl,
      statusBase,
      chatBase,
      jsa,
      userAgent,
      startedAt: sessionStartedAt(sessionId),
    })
  } catch (error) {
    const mapped = asApiError(error)
    if (mapped.retryHint) sharedRequestGate.penalise(mapped.retryHint)
    return errorResponse(mapped.status || 503, mapped.code || CODES.upstreamUnavailable, mapped.message)
  }

  if (!upstreamResponse.ok) {
    const upstreamText = await upstreamResponse.text().catch(() => "")
    const mapped = classifyUpstream(upstreamResponse.status, upstreamText, {
      model: model.id,
      userAgent,
    })
    if (mapped.retryHint) sharedRequestGate.penalise(mapped.retryHint)
    return errorResponse(
      mapped.status,
      mapped.code,
      mapped.message,
      mapped.keepSignIn ? { "x-magpie-sign-in": "kept" } : {},
    )
  }

  sharedRequestGate.recover()

  const reader = upstreamResponse.body?.getReader?.() ?? null
  let upstreamClosed = false
  const cancelUpstream = () => {
    if (!reader || upstreamClosed) return undefined
    upstreamClosed = true
    try {
      const pending = reader.cancel()
      if (pending && typeof pending.catch === "function") pending.catch(() => {})
    } catch {
      return undefined
    }
    return undefined
  }

  const modelLabel = String(rawModel ?? model.id)
  if (wantsStream) {
    return sseResponse(
      streamFramesToOpenAI({
        source: textChunks(reader),
        model: modelLabel,
        promptChars: characters,
        includeUsage,
        onCancel: cancelUpstream,
      }),
    )
  }

  try {
    const { content } = await collectFrames(textChunks(reader))
    const payload = completionOf({
      id: `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      model: modelLabel,
      created: Math.floor(Date.now() / 1000),
      content,
      promptChars: characters,
    })
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  } catch (error) {
    const mapped = asApiError(error)
    return errorResponse(mapped.status || 502, mapped.code || CODES.upstreamError, mapped.message)
  }
}

async function relayImage({
  body,
  signal,
  fetchImpl,
  statusBase,
  chatBase,
  jsa,
  userAgent,
  sessionId,
}) {
  let request
  try {
    request = readImageRequest(body)
  } catch (error) {
    const mapped = asApiError(error)
    return errorResponse(mapped.status || 400, mapped.code || CODES.invalidRequest, mapped.message)
  }

  const turn = imageTurnOptions()
  let upstreamResponse
  try {
    await sharedRequestGate()
    upstreamResponse = await openChatStream({
      history: imageHistoryOf(request.prompt),
      model: turn.model,
      image: true,
      reasoningEffort: turn.reasoningEffort,
      signal,
      fetchImpl,
      statusBase,
      chatBase,
      jsa,
      userAgent,
      startedAt: sessionStartedAt(sessionId),
    })
  } catch (error) {
    const mapped = asApiError(error)
    if (mapped.retryHint) sharedRequestGate.penalise(mapped.retryHint)
    return errorResponse(mapped.status || 503, mapped.code || CODES.upstreamUnavailable, mapped.message)
  }

  if (!upstreamResponse.ok) {
    const upstreamText = await upstreamResponse.text().catch(() => "")
    const mapped = classifyUpstream(upstreamResponse.status, upstreamText, {
      model: request.model,
      userAgent,
    })
    if (mapped.retryHint) sharedRequestGate.penalise(mapped.retryHint)
    return errorResponse(
      mapped.status,
      mapped.code,
      mapped.message,
      mapped.keepSignIn ? { "x-magpie-sign-in": "kept" } : {},
    )
  }

  sharedRequestGate.recover()

  try {
    const collected = await collectImage(textChunks(upstreamResponse.body?.getReader?.() ?? null))
    if (collected.images.length === 0) {
      const detail = collected.failure || collected.text
      return errorResponse(
        502,
        CODES.upstreamError,
        `上游这一轮没有返回图像帧${detail ? `：${String(detail).slice(0, 300)}` : ""}。这个通道的生图开关是请求体 metadata.toolChoice.GenerateImage，若上游没启用该工具，只能如实报错。`,
      )
    }
    const payload = imageResponseBody({
      created: Math.floor(Date.now() / 1000),
      images: collected.images,
      prompt: request.prompt,
    })
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  } catch (error) {
    const mapped = asApiError(error)
    if (mapped.retryHint) sharedRequestGate.penalise(mapped.retryHint)
    return errorResponse(mapped.status || 502, mapped.code || CODES.upstreamError, mapped.message)
  }
}

export const DuckAiPlugin = async (input = {}, options = {}) => {
  const optionOn = (key) => input?.magpie?.option?.(PROVIDER, key) === true
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch
  const statusBase = String(options?.apiBase || API_BASE).replace(/\/+$/, "")
  const chatBase = String(options?.chatBase || CHAT_BASE).replace(/\/+$/, "")
  const jsa = options?.jsa === true
  const userAgent = (() => {
    const injected = typeof options?.userAgent === "string" ? options.userAgent.trim() : ""
    if (injected) return injected
    if (typeof options?.fetch === "function") return UA
    return currentUserAgent()
  })()
  const minimumGapMs = Number.isFinite(options?.minGapMs) ? Math.max(0, Number(options.minGapMs)) : MINIMUM_GAP_MS
  const penaltyBaseMs = Number.isFinite(options?.penaltyBaseMs)
    ? Math.max(0, Number(options.penaltyBaseMs))
    : RATE_LIMIT_BASE_MS
  const penaltyCapMs = Number.isFinite(options?.penaltyCapMs)
    ? Math.max(0, Number(options.penaltyCapMs))
    : RATE_LIMIT_CAP_MS
  const clientRejectedFloorMs = Number.isFinite(options?.clientRejectedFloorMs)
    ? Math.max(0, Number(options.clientRejectedFloorMs))
    : CLIENT_REJECTED_FLOOR_MS
  sharedRequestGate = createThrottle({ minimumGapMs, penaltyBaseMs, penaltyCapMs, clientRejectedFloorMs })

  let catalogueInFlight = null

  const refreshCatalogue = () => {
    const job = (async () => {
      try {
        const payload = await listCatalogue({
          fetchImpl,
          statusBase,
          signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS),
        })
        adoptLiveCatalogue(payload)
        return true
      } catch {
        return false
      } finally {
        catalogueInFlight = null
      }
    })()
    catalogueInFlight = job
    return job
  }

  const deadlineOf = (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(() => resolve(false), milliseconds)
    })

  const loadCatalogue = async () => {
    if (!catalogueIsStale()) return
    const job = catalogueInFlight ?? refreshCatalogue()
    let settled = false
    job.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await Promise.race([job.catch(() => false), deadlineOf(CATALOGUE_TIMEOUT_MS + 500)])
    if (!settled) catalogueInFlight = null
  }

  return {
    config: (cfg) => {
      cfg.provider ??= {}
      if (cfg.provider[PROVIDER]) return cfg.provider[PROVIDER]
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: staticModelTable(),
        searches: false,
      }
      void loadCatalogue()
      return cfg.provider[PROVIDER]
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,
      refreshLead: 0,
      single: true,

      options: [
        {
          key: "reasoning_mode",
          label: "推理模式",
          description:
            "开着时按目录授予的档位请求推理（免登录模型目前只有 low 档）；关着用 none，也就是快速档。目录没授予任何非 none 档的模型不受影响。",
          default: false,
          placement: "top",
        },
        {
          key: "reasoning_medium",
          label: "中档推理（目录授予时）",
          description:
            "开着时，对目录明确授予了 medium 档的模型请求 medium；没授予的模型仍按推理模式选档。当前目录里免登录模型没有授予 medium，所以这个开关多数时候不生效。",
          default: false,
          placement: "top",
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "无需登录 · 直接启用",
          async authorize() {
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions:
                "Duck.ai 的匿名对话通道不需要账号，也不需要 API key。点继续即可启用；之后所有对话都按匿名身份直连 duck.ai。",
              async callback() {
                return {
                  type: "success",
                  access: ANONYMOUS_ACCESS,
                  refresh: ANONYMOUS_ACCESS,
                  expires: NO_EXPIRY,
                  accountId: ANONYMOUS_ACCOUNT_LABEL,
                  uid: ANONYMOUS_UID,
                }
              },
            }
          },
        },
      ],

      async refresh() {
        return undefined
      },

      async loader() {
        return {
          baseURL: chatBase,
          apiKey: "",
          headers: {},

          async fetch(requestInput, init) {
            const requestUrl = urlOf(requestInput)
            const method = String(
              init?.method ?? (requestInput instanceof Request ? requestInput.method : "GET"),
            ).toUpperCase()
            let pathname = requestUrl
            try {
              pathname = new URL(requestUrl).pathname
            } catch {
              pathname = requestUrl
            }

            if (method === "GET" && /\/models\/?$/.test(pathname)) return modelsResponse()

            const isChatRequest = method === "POST" && /\/chat\/completions\/?$/.test(pathname)
            const isImageRequest = method === "POST" && /\/images\/generations\/?$/.test(pathname)
            if (!isChatRequest && !isImageRequest) {
              return errorResponse(
                501,
                CODES.notImplemented,
                `该端点没有实现：${method} ${requestUrl}。本插件只提供 /chat/completions、/images/generations 与 /models。`,
              )
            }

            let body
            try {
              const rawBody = await bodyTextOf(requestInput, init)
              body = rawBody ? JSON.parse(rawBody) : {}
            } catch {
              return errorResponse(400, CODES.invalidRequest, "请求体不是合法 JSON")
            }

            const signals = [AbortSignal.timeout(CHAT_TIMEOUT_MS)]
            if (init?.signal) signals.push(init.signal)
            if (requestInput instanceof Request && requestInput.signal) signals.push(requestInput.signal)
            const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]

            try {
              const passthrough = {
                body,
                signal,
                fetchImpl,
                statusBase,
                chatBase,
                jsa,
                userAgent,
                sessionId: sessionIdOf(requestInput, init),
              }
              return isImageRequest ? await relayImage(passthrough) : await relayChat({ ...passthrough, optionOn })
            } catch (error) {
              const mapped = asApiError(error)
              return errorResponse(mapped.status || 502, mapped.code || CODES.internalError, mapped.message)
            }
          },
        }
      },

      async usage() {
        return buildUsageFor()
      },
    },

    provider: {
      id: PROVIDER,

      async models() {
        await loadCatalogue()
        return providerModelTable()
      },
    },

    "chat.headers": async (requestInput, output) => {
      const sessionId = String(requestInput?.sessionID ?? "").trim()
      if (!sessionId) return
      output.headers ??= {}
      output.headers[SESSION_HEADER] = sessionId
    },
  }
}

export const _internal = Object.freeze({
  ANONYMOUS_UID,
  allModelIds,
  modelSupportsImage,
  providerModelTable,
  resolveModel,
  staticModelTable,
})
