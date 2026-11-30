import {
  API_BASE,
  CHAT_BASE,
  CHAT_PATH,
  MODELS_PATH,
  UA,
} from "./context.mjs"
import { ApiError, CODES, apiErrorFromUpstream, parseUpstreamBody } from "./errors.mjs"

export async function buildChallengeHeader() {
  throw new ApiError(
    "本插件不在进程内执行 Duck.ai 下发的校验脚本：沙箱不是安全边界。请在同一个网络的桌面 Chrome 里打开 https://duck.ai/chat，解一次鸭子方块（人机验证），然后再发这条消息。",
    { status: 502, code: CODES.needsHumanChallenge },
  )
}

export { forgetClientIdentity, forgetFeVersion } from "./identity.mjs"

export function buildChatBody({ history, model, reasoningEffort = "none", image = false }) {
  const body = {
    model: String(model ?? ""),
    messages: Array.isArray(history) ? history : [],
    canUseTools: image === true,
    canUseApproxLocation: null,
    canDelegateImageGeneration: image === true ? true : null,
    canUseWebSearch: false,
    canUploadFiles: false,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
  }
  const effort = String(reasoningEffort ?? "").trim()
  if (effort) body.reasoningEffort = effort
  if (image === true) body.metadata = { toolChoice: { GenerateImage: true } }
  return body
}

export function buildChatHeaders({ userAgent = UA }) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": userAgent,
    "sec-fetch-mode": "cors",
  }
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

async function postChat({ fetchImpl, chatBase, userAgent, body, signal }) {
  try {
    return await fetchImpl(`${chatBase}${CHAT_PATH}`, {
      method: "POST",
      headers: buildChatHeaders({ userAgent }),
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
  throw apiErrorFromUpstream(response.status, text)
}

function errorFromResponseBody(status, text) {
  const body = parseUpstreamBody(text)
  return apiErrorFromUpstream(body.status || status, text)
}

export async function openChatStream({
  history,
  model,
  reasoningEffort = "none",
  image = false,
  signal,
  fetchImpl = fetch,
  chatBase = CHAT_BASE,
  userAgent = UA,
} = {}) {
  const body = buildChatBody({ history, model, reasoningEffort, image })
  const response = await postChat({ fetchImpl, chatBase, userAgent, body, signal })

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
