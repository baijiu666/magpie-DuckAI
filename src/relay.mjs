import { errorFrame, errorFromFrame, imageFailureError } from "./errors.mjs"

const encoder = new TextEncoder()

const CONTROL_MARKER_PATTERN =
  /\[(?:PING|DONE|LIMIT_CONVERSATION(?::[^\]]*)?|CHAT_TITLE(?::[^\]]*)?|FIXED_COST_WINDOW_USAGE(?::[^\]]*)?|SUMMARY_REFRESH_HINT(?::[^\]]*)?)\]/g

const EMPTY_ANSWER_NOTE = "（Duck.ai 上游这次没有返回文本内容）"

export function stripControlMarkers(text) {
  return String(text ?? "").replace(CONTROL_MARKER_PATTERN, "").trim()
}

export function hasTerminalMarker(text) {
  return /\[DONE\]/.test(String(text ?? ""))
}

function partsText(parts) {
  const collected = []
  for (const part of parts) {
    if (typeof part === "string") {
      collected.push(part)
      continue
    }
    if (!part || typeof part !== "object") continue
    const type = String(part.type ?? "")
    if (type && type !== "text" && type !== "input_text" && type !== "output_text") continue
    if (typeof part.text === "string") collected.push(part.text)
    else if (typeof part.content === "string") collected.push(part.content)
  }
  return collected.join("")
}

function textOfFrameBody(body) {
  if (typeof body === "string") return body
  if (!body || typeof body !== "object") return ""
  const candidates = [body.message, body.content, body.text, body.delta]
  for (const candidate of candidates) {
    if (typeof candidate === "string") return candidate
    if (Array.isArray(candidate)) {
      const text = partsText(candidate)
      if (text) return text
      continue
    }
    if (candidate && typeof candidate === "object") {
      const nested = candidate.message ?? candidate.content ?? candidate.text
      if (typeof nested === "string") return nested
      if (Array.isArray(nested)) {
        const text = partsText(nested)
        if (text) return text
      }
    }
  }
  return ""
}

function parseJsonObject(raw) {
  const text = String(raw ?? "").trim()
  if (!text.startsWith("{")) return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null
}

export function readFrame(rawFrame) {
  const raw = String(rawFrame ?? "")
  if (!raw.trim()) return { kind: "empty" }
  if (hasTerminalMarker(raw)) {
    const text = stripControlMarkers(raw)
    return text ? { kind: "text", text, terminal: true } : { kind: "terminal" }
  }
  const body = parseJsonObject(raw)
  if (!body) {
    const text = stripControlMarkers(raw)
    return text ? { kind: "text", text } : { kind: "ignored" }
  }
  const action = typeof body.action === "string" ? body.action : ""
  const errorType = typeof body.type === "string" ? body.type : ""
  if (action === "error" || errorType.startsWith("ERR_")) return { kind: "error", payload: body }
  const role = typeof body.role === "string" ? body.role : ""
  if (role === "" || role === "assistant") {
    const text = stripControlMarkers(textOfFrameBody(body))
    return text ? { kind: "text", text } : { kind: "ignored" }
  }
  return { kind: "ignored" }
}

function frameOfLine(line) {
  const text = String(line ?? "").trim()
  if (!text) return ""
  if (text.startsWith("data:")) return text.slice(5).trim()
  if (text.startsWith("event:")) return ""
  if (text.startsWith("id:")) return ""
  if (text.startsWith("retry:")) return ""
  if (text.startsWith(":")) return ""
  return text
}

export async function* frameTexts(source) {
  let buffer = ""
  for await (const chunk of source) {
    buffer += String(chunk ?? "")
    for (;;) {
      const newline = buffer.search(/\r?\n/)
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      const skip = buffer[newline] === "\r" ? 2 : 1
      buffer = buffer.slice(newline + skip)
      const frame = frameOfLine(line)
      if (frame) yield frame
    }
  }
  const tail = frameOfLine(buffer)
  if (tail) yield tail
}

export async function* textChunks(reader, { primeBytes = null } = {}) {
  const decoder = new TextDecoder()
  if (primeBytes?.length) {
    const head = decoder.decode(primeBytes, { stream: true })
    if (head) yield head
  }
  if (!reader) return
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (text) yield text
    }
    const tail = decoder.decode()
    if (tail) yield tail
  } finally {
    try {
      reader.releaseLock()
    } catch {
      return
    }
  }
}

export function chunkOf({ id, model, created, delta = {}, finishReason = null, usage, emptyChoices = false }) {
  const obj = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: emptyChoices ? [] : [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) obj.usage = usage
  return `data: ${JSON.stringify(obj)}\n\n`
}

export function estimateUsage(promptChars, completionChars) {
  const prompt = Math.max(1, Math.round(Number(promptChars || 0) / 4))
  const completion = Math.max(1, Math.round(Number(completionChars || 0) / 4))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

export function streamFramesToOpenAI({ source, model, promptChars = 0, includeUsage = false, onCancel }) {
  const id = `chatcmpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const created = Math.floor(Date.now() / 1000)
  let sentRole = false
  let completionChars = 0
  let closed = false
  let sawText = false

  return new ReadableStream({
    async start(controller) {
      const push = (data) => {
        if (closed) return false
        try {
          controller.enqueue(encoder.encode(data))
          return true
        } catch {
          closed = true
          return false
        }
      }
      const sendRole = () => {
        if (sentRole) return
        sentRole = true
        push(chunkOf({ id, model, created, delta: { role: "assistant", content: "" } }))
      }
      const sendText = (text) => {
        if (!text) return
        sendRole()
        sawText = true
        completionChars += text.length
        push(chunkOf({ id, model, created, delta: { content: text } }))
      }

      try {
        for await (const frame of frameTexts(source)) {
          if (closed) return
          const read = readFrame(frame)
          if (read.kind === "error") throw errorFromFrame(read.payload)
          if (read.kind === "text") sendText(read.text)
          if (isTerminal(read)) break
        }
        if (closed) return
        if (!sawText) sendText(EMPTY_ANSWER_NOTE)
        sendRole()
        push(chunkOf({ id, model, created, delta: {}, finishReason: "stop" }))
        if (includeUsage) {
          push(
            chunkOf({
              id,
              model,
              created,
              emptyChoices: true,
              usage: estimateUsage(promptChars, completionChars),
            }),
          )
        }
        push("data: [DONE]\n\n")
        if (!closed) controller.close()
      } catch (error) {
        push(errorFrame(error))
        push("data: [DONE]\n\n")
        try {
          controller.close()
        } catch {
          return
        }
      }
    },
    cancel() {
      closed = true
      try {
        const pending = onCancel?.()
        if (pending && typeof pending.catch === "function") pending.catch(() => {})
      } catch {
        return
      }
    },
  })
}

function isTerminal(read) {
  return read.terminal === true || read.kind === "terminal"
}

export async function collectFrames(source) {
  const collected = []
  let terminal = false
  for await (const frame of frameTexts(source)) {
    const read = readFrame(frame)
    if (read.kind === "error") throw errorFromFrame(read.payload)
    if (read.kind === "text") collected.push(read.text)
    if (isTerminal(read)) {
      terminal = true
      break
    }
  }
  const content = collected.join("")
  return { content: content || EMPTY_ANSWER_NOTE, terminal }
}

export function readImageFrame(rawFrame) {
  const body = parseJsonObject(rawFrame)
  if (!body) return null
  const role = typeof body.role === "string" ? body.role : ""
  if ((role === "generated-image" || role === "partial-image") && typeof body.result === "string" && body.result) {
    return {
      kind: role === "partial-image" ? "partial" : "final",
      id: String(body.id ?? body.toolCallId ?? ""),
      base64: body.result,
      format: String(body.format ?? "png"),
      width: Number(body.width) || 0,
      height: Number(body.height) || 0,
      title: "",
      error: "",
    }
  }
  if (role === "ui-component" && body.name === "generate-image") {
    const data = body.data && typeof body.data === "object" ? body.data : {}
    const id = String(body.id ?? data.id ?? body.toolCallId ?? "")
    const failure = data.error ?? (String(data.status ?? "") === "error" ? "generate-image 回 error" : "")
    if (failure) {
      return { kind: "error", id, base64: "", format: "", width: 0, height: 0, title: "", error: String(failure) }
    }
    const base64 = typeof data.b64Image === "string" ? data.b64Image : ""
    if (!base64) return null
    return {
      kind: String(data.status ?? "") === "success" ? "final" : "partial",
      id,
      base64,
      format: String(data.format ?? "png"),
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      title: String(data.imageTitle ?? ""),
      error: "",
    }
  }
  return null
}

export async function collectImage(source) {
  const byId = new Map()
  const order = []
  let failure = ""
  let text = ""
  for await (const frame of frameTexts(source)) {
    const image = readImageFrame(frame)
    if (image) {
      if (image.kind === "error") {
        failure = failure || image.error
        continue
      }
      const key = image.id || "__single__"
      if (!byId.has(key)) order.push(key)
      const previous = byId.get(key)
      if (!previous || previous.kind !== "final") byId.set(key, image)
      continue
    }
    const read = readFrame(frame)
    if (read.kind === "error") throw errorFromFrame(read.payload)
    if (read.kind === "text") text += read.text
    if (isTerminal(read)) break
  }
  if (failure && byId.size === 0) throw imageFailureError(failure)
  const images = order.map((key) => byId.get(key)).filter(Boolean)
  return { images, text: text.trim(), failure }
}

export function completionOf({ id, model, created, content, promptChars }) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: estimateUsage(promptChars, content.length),
  }
}

export function sseResponse(stream) {
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}
