export const CODES = Object.freeze({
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
})

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", internal = false, keepSignIn = false, retryHint = "" } = {}) {
    super(String(message ?? ""))
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.internal = internal
    this.keepSignIn = keepSignIn
    this.retryHint = retryHint
  }
}

export function asApiError(error, fallbackMessage = "插件内部错误") {
  if (error instanceof ApiError) return error
  const message = error?.message ?? String(error ?? fallbackMessage)
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return new ApiError(`等待上游超时：${message}`, { status: 504, code: CODES.upstreamTimeout })
  }
  const status = Number(error?.status) || 0
  if (status >= 400) {
    const code = Object.values(CODES).includes(error?.code) ? error.code : ""
    return new ApiError(message, {
      status,
      code,
      keepSignIn: error?.keepSignIn === true,
      retryHint: typeof error?.retryHint === "string" ? error.retryHint : "",
    })
  }
  return new ApiError(message, { status: 502, code: CODES.internalError, internal: true })
}

function errorTypeOf(status, code) {
  if (code === CODES.invalidRequest || status === 400) return "invalid_request_error"
  if (code === CODES.modelNotFound || status === 404) return "not_found_error"
  if (code === CODES.signInRequired || status === 401) return "authentication_error"
  if (code === CODES.rateLimited || status === 429) return "rate_limit_error"
  if (code === CODES.notImplemented || status === 501) return "not_implemented"
  return "upstream_error"
}

export function errorResponse(status, code, message, headers = {}) {
  const payload = {
    error: {
      message: String(message ?? ""),
      type: errorTypeOf(status, code),
      code,
      status,
    },
  }
  const out = { "content-type": "application/json; charset=utf-8", ...headers }
  if ((status === 401 || status === 403) && code !== CODES.countryNotSupported && out["x-magpie-sign-in"] === undefined) {
    out["x-magpie-sign-in"] = "kept"
  }
  return new Response(JSON.stringify(payload), { status, headers: out })
}

export function errorFrame(error) {
  const err = asApiError(error)
  const status = Number(err.status) || 502
  const payload = {
    error: {
      message: err.message,
      type: "upstream_error",
      code: err.code || (status >= 500 ? CODES.upstreamUnavailable : CODES.upstreamError),
      status,
    },
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function parseUpstreamBody(text) {
  const raw = String(text ?? "").trim()
  const empty = { raw: "", type: "", status: 0, message: "", overrideCode: "", retriable: undefined, json: null }
  if (!raw) return empty
  if (raw.startsWith("{") || raw.startsWith("[")) {
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      return { ...empty, raw, message: raw.slice(0, 400) }
    }
    if (json && typeof json === "object" && !Array.isArray(json)) {
      const status = Number(json.status) || 0
      const type = typeof json.type === "string" ? json.type : ""
      const overrideCode = typeof json.overrideCode === "string" ? json.overrideCode : String(json.overrideCode ?? "")
      const message =
        (typeof json.error === "string" && json.error) ||
        (typeof json.error?.message === "string" && json.error.message) ||
        (typeof json.message === "string" && json.message) ||
        (typeof json.detail === "string" && json.detail) ||
        (typeof json.reason === "string" && json.reason) ||
        ""
      const code =
        (typeof json.code === "string" && json.code) || (typeof json.error?.code === "string" && json.error.code) || ""
      return {
        raw,
        type,
        status,
        message,
        code,
        overrideCode,
        retriable: typeof json.retriable === "boolean" ? json.retriable : undefined,
        json,
      }
    }
  }
  return { ...empty, raw, message: raw.slice(0, 400) }
}

const INPUT_LIMIT_TYPES = new Set(["ERR_INPUT_LIMIT", "ERR_SELECTION_INPUT_LIMIT"])

const RATE_LIMIT_TYPES = new Set([
  "ERR_OUTPUT_LIMIT",
  "ERR_CONVERSATION_LIMIT",
  "ERR_USER_LIMIT",
  "ERR_ACCOUNT_LIMIT",
  "ERR_RATE_LIMIT",
  "ERR_VOICE_LIMIT",
  "ERR_SERVICE_LIMIT",
  "ERR_DICTATION_SERVER",
])

const REFUSAL_TYPES = new Set(["ERR_REFUSAL", "ERR_MODERATION_FLAG", "ERR_MODERATION_UNAVAILABLE"])

const IMAGE_FAILURE_TYPES = new Set(["ERR_IMAGE_PROCESSING"])

const IMAGE_LIMIT_TYPES = new Set(["ERR_IMAGE_GENERATION_LIMIT"])

const BROKEN_UPSTREAM_TYPES = new Set([
  "ERR_UNKNOWN",
  "ERR_UPSTREAM",
  "ERR_SERVICE_UNAVAILABLE",
  "ERR_SERVICE_OFFLINE",
  "ERR_EMPTY_RESPONSE",
  "ERR_RESPONSE_PARSING",
])

function upstreamDetailOf(body, status) {
  const parts = []
  if (body.type) parts.push(body.type)
  if (body.overrideCode) parts.push(`overrideCode=${body.overrideCode}`)
  if (body.message) parts.push(body.message)
  const detail = parts.join(" ")
  return detail || `HTTP ${status}`
}

export function classifyUpstream(status, text, { model = "", userAgent = "" } = {}) {
  const body = parseUpstreamBody(text)
  const upstreamType = body.type
  const detail = upstreamDetailOf(body, status)
  const modelNote = model ? `（请求的模型：${model}）` : ""
  const identityNote = userAgent
    ? `（本次发出的客户端身份：${/Chrome\/([\d.]+)/.exec(userAgent)?.[1] ?? "非 Chrome 标识"}）`
    : ""

  if (upstreamType === "ERR_CHALLENGE") {
    return {
      status: 502,
      code: CODES.needsHumanChallenge,
      message: `Duck.ai 要求在浏览器里做一次性人机验证，而且当前客户端身份与已验证的那个不一致${identityNote}${detail}${modelNote}。这条信任是**按出口网络/IP 加 UA 里的确切身份**记的，不是按账号，也没有 cookie；Chrome 自动升级换掉 UA、或换代理节点，都会让窗口作废（插件和用户的浏览器同时失效）。请在同一个网络的桌面 Chrome 里打开 https://duck.ai/chat，解一次鸭子方块，再跑 node scripts/trust.mjs 把这次的身份记下来。`,
    }
  }

  if (upstreamType === "ERR_BN_LIMIT") {
    const overrideCode = body.overrideCode
    const hint =
      overrideCode === "9fb9" || overrideCode === "80a6"
        ? "客户端少了 UA 或 sec-fetch-mode，属于插件自身的形状问题"
        : "当前网络还没通过验证，或这个客户端形状不被接受"
    return {
      status: 502,
      code: CODES.clientRejected,
      retryHint: "client-rejected",
      message: `Duck.ai 拒绝了这次请求：${hint}（ERR_BN_LIMIT，overrideCode=${overrideCode || "unknown"}）${modelNote}。这不是额度问题，也不是限流；请先跑 node scripts/trust.mjs 在同一个网络里打开信任窗口，再用 node scripts/probe-live.mjs 复查。不要连续重试。`,
    }
  }

  if (IMAGE_LIMIT_TYPES.has(upstreamType)) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
      message: `上游图像生成额度受限：${detail}${modelNote}。稍后再试。`,
    }
  }

  if (IMAGE_FAILURE_TYPES.has(upstreamType)) {
    return {
      status: 502,
      code: CODES.upstreamError,
      message: `上游图像处理失败：${detail}${modelNote}`,
    }
  }

  if (INPUT_LIMIT_TYPES.has(upstreamType)) {
    return {
      status: 400,
      code: CODES.invalidRequest,
      message: `上游拒收这段输入（太长或格式不支持）：${detail}${modelNote}`,
    }
  }

  if (RATE_LIMIT_TYPES.has(upstreamType)) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
      message: `上游用量或频率受限：${detail}${modelNote}。稍后重试。`,
    }
  }

  if (upstreamType.startsWith("ERR_MODEL")) {
    return {
      status: 404,
      code: CODES.modelNotFound,
      message: `Duck.ai 不提供这个模型（或该模型不再免登录可用）：${detail}${modelNote}`,
    }
  }

  if (upstreamType === "ERR_COUNTRY_NOT_SUPPORTED") {
    return {
      status: 403,
      code: CODES.countryNotSupported,
      message: `Duck.ai 不向当前出口地区提供服务（${detail}${modelNote}）：这是地区限制，不是登录问题，也不是限流。请换一条能被 duck.ai 服务的代理线路（换线路等于换出口 IP，之前打开的信任窗口也会作废，需要重新解一次人机验证）。`,
    }
  }

  if (REFUSAL_TYPES.has(upstreamType)) {
    return {
      status: 400,
      code: CODES.invalidRequest,
      message: `上游拒绝回答这段内容：${detail}${modelNote}`,
    }
  }

  if (upstreamType === "ERR_BAD_REQUEST") {
    return {
      status: 400,
      code: CODES.invalidRequest,
      message: `上游认为请求不合法：${detail}${modelNote}`,
    }
  }

  if (BROKEN_UPSTREAM_TYPES.has(upstreamType)) {
    return {
      status: 503,
      code: CODES.upstreamUnavailable,
      retryHint: "upstream",
      message: `上游这一轮没有产出可用回答：${detail}${modelNote}。稍后重试。`,
    }
  }

  if (status === 401 || status === 403) {
    return {
      status: 403,
      code: CODES.signInRequired,
      keepSignIn: true,
      message: `上游拒绝了匿名请求：${detail}${modelNote}`,
    }
  }

  if (status === 400 || status === 413) {
    return { status: 400, code: CODES.invalidRequest, message: `上游返回 HTTP ${status}：${detail}${modelNote}` }
  }

  if (status === 404) {
    return { status: 404, code: CODES.modelNotFound, message: `上游返回 HTTP 404：${detail}${modelNote}` }
  }

  if (status === 418) {
    return {
      status: 502,
      code: CODES.needsHumanChallenge,
      message: `Duck.ai 回了 418 但没给错误类型：先按「需要一次性人机验证」处理（${detail}${modelNote}）。在同一个网络里用 Chrome 打开 https://duck.ai/chat 解一次鸭子方块，再重试。`,
    }
  }

  if (status === 429) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
      message: `上游限流或拦截了这次请求（HTTP ${status}）：${detail}${modelNote}。稍后重试。`,
    }
  }

  if (status >= 500) {
    return {
      status: 503,
      code: CODES.upstreamUnavailable,
      retryHint: "upstream",
      message: `Duck.ai 上游暂时不可用（HTTP ${status}）：${detail}`,
    }
  }

  return {
    status: 502,
    code: CODES.upstreamError,
    message: `Duck.ai 上游返回无法归类的结果（HTTP ${status}）：${detail}`,
  }
}

export function looksLikeErrorJson(text) {
  const raw = String(text ?? "").trimStart()
  if (!raw.startsWith("{")) return null
  const body = parseUpstreamBody(raw)
  if (!body.json) return null
  if (body.type.startsWith("ERR_") || body.json.action === "error") return classifyUpstream(Number(body.status) || 502, raw)
  return null
}

export function errorFromFrame(frameBody) {
  const raw = typeof frameBody === "string" ? frameBody : JSON.stringify(frameBody ?? {})
  const body = parseUpstreamBody(raw)
  const mapped = classifyUpstream(Number(body.status) || 502, raw)
  return new ApiError(mapped.message, {
    status: mapped.status,
    code: mapped.code,
    keepSignIn: mapped.keepSignIn === true,
    retryHint: mapped.retryHint,
  })
}

export function imageFailureError(detail) {
  const text = String(detail ?? "").trim() || "上游没有给出原因"
  if (/image_generation_limit|err_image_generation_limit/i.test(text)) {
    return new ApiError(`上游图像生成额度受限：${text}。稍后再试。`, {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
    })
  }
  if (/err_image_processing/i.test(text)) {
    return new ApiError(`上游图像处理失败：${text}`, { status: 502, code: CODES.upstreamError })
  }
  return new ApiError(`这一轮没有生成图像：${text}`, { status: 502, code: CODES.upstreamError })
}
