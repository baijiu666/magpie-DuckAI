import { CONTEXT_BUDGET_CHARS, MAX_MESSAGE_CHARS } from "./context.mjs"

const IMAGE_OMITTED_NOTE = "图片已省略：本通道只转发文字，模型收不到图片"
const FILE_OMITTED_NOTE = "附件已省略：本通道只转发文字，文件内容没有发送"
const TOOL_RESULT_PREFIX = "[工具结果]"

function textOfParts(parts) {
  const collected = []
  for (const part of parts) {
    if (part == null) continue
    if (typeof part === "string") {
      collected.push(part)
      continue
    }
    const type = String(part.type ?? "")
    if (type === "text" || type === "input_text" || type === "output_text") {
      collected.push(String(part.text ?? ""))
      continue
    }
    if (type === "tool_call" || type === "tool-call") {
      const call = part.tool_call ?? part
      collected.push(`[调用工具 ${call?.name ?? "tool"}：${String(call?.arguments ?? "").slice(0, 300)}]`)
      continue
    }
    if (typeof part.text === "string") collected.push(part.text)
  }
  return collected.join("\n").trim()
}

export function textOfContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (typeof content === "number" || typeof content === "boolean") return String(content)
  if (Array.isArray(content)) return textOfParts(content)
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text
    if (typeof content.content === "string") return content.content
    if (Array.isArray(content.content)) return textOfParts(content.content)
    return ""
  }
  return String(content)
}

function roleOf(rawRole) {
  const role = String(rawRole ?? "user").toLowerCase()
  if (role === "developer") return "system"
  if (role === "system") return "system"
  if (role === "assistant") return "assistant"
  return "user"
}

function countOfKind(content, kinds) {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    const type = String(part.type ?? "")
    if (kinds.includes(type)) total += 1
  }
  return total
}

export function partsFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  const parts = []
  for (const message of list) {
    const originalRole = String(message?.role ?? "user").toLowerCase()
    const role = roleOf(message?.role)
    let text = textOfContent(message?.content)

    const calls = Array.isArray(message?.tool_calls)
      ? message.tool_calls
      : Array.isArray(message?.toolCalls)
        ? message.toolCalls
        : []
    if (calls.length > 0) {
      const callNotes = calls.map(
        (call) =>
          `[调用工具 ${call?.function?.name ?? call?.name ?? "tool"}：${String(call?.function?.arguments ?? call?.arguments ?? "").slice(0, 300)}]`,
      )
      text = [text, ...callNotes].filter(Boolean).join("\n")
    }

    if (originalRole === "tool" || originalRole === "function") {
      text = `${TOOL_RESULT_PREFIX}\n${text}`
    }

    const imageCount = countOfKind(message?.content, ["image_url", "image", "input_image"])
    const fileCount = countOfKind(message?.content, ["file", "input_file", "attachment", "pdf"])
    if (imageCount > 0) {
      const note =
        imageCount === 1 ? `[${IMAGE_OMITTED_NOTE}]` : `[${imageCount} 张${IMAGE_OMITTED_NOTE}]`
      text = [text, note].filter(Boolean).join("\n")
    }
    if (fileCount > 0) {
      const note = fileCount === 1 ? `[${FILE_OMITTED_NOTE}]` : `[${fileCount} 个${FILE_OMITTED_NOTE}]`
      text = [text, note].filter(Boolean).join("\n")
    }

    if (!text) continue
    parts.push({ role, text, images: imageCount, files: fileCount })
  }
  return parts
}

export function foldSystemIntoFirstUser(parts) {
  const systemTexts = parts.filter((part) => part.role === "system" && part.text).map((part) => part.text)
  const rest = parts.filter((part) => part.role !== "system").map((part) => ({ ...part }))
  if (systemTexts.length === 0) return rest
  const instructions = systemTexts.join("\n\n")
  const firstUserIndex = rest.findIndex((part) => part.role === "user")
  if (firstUserIndex >= 0) {
    rest[firstUserIndex].text = [instructions, rest[firstUserIndex].text].filter(Boolean).join("\n\n")
    return rest
  }
  return [{ role: "user", text: instructions, images: 0, files: 0 }, ...rest]
}

export function mergeAdjacent(parts) {
  const merged = []
  for (const part of parts) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === part.role) {
      previous.text = [previous.text, part.text].filter(Boolean).join("\n\n")
      previous.images += part.images
      previous.files += part.files
      continue
    }
    merged.push({ ...part })
  }
  return merged
}

export function clipText(text, max) {
  const value = String(text ?? "")
  if (!Number.isFinite(max) || max <= 0) return ""
  if (value.length <= max) return value
  const marker = "\n…(中间省略)…\n"
  if (max <= marker.length + 8) return value.slice(0, max)
  const usable = max - marker.length
  const head = Math.max(1, Math.floor(usable * 0.55))
  const tail = Math.max(0, usable - head)
  return value.slice(0, head) + marker + (tail > 0 ? value.slice(-tail) : "")
}

export function trimParts(parts, { budget = CONTEXT_BUDGET_CHARS, maxMessage = MAX_MESSAGE_CHARS } = {}) {
  const clipped = parts.map((part) => ({ ...part, text: clipText(part.text, maxMessage) }))
  const total = clipped.reduce((sum, part) => sum + part.text.length, 0)
  if (total <= budget) return clipped
  const kept = []
  let used = 0
  for (let index = clipped.length - 1; index >= 0; index -= 1) {
    const part = clipped[index]
    const cost = part.text.length + 2
    if (used + cost > budget) {
      if (kept.length === 0) {
        const room = Math.max(200, budget - used)
        kept.unshift({ ...part, text: clipText(part.text, room) })
      }
      continue
    }
    kept.unshift(part)
    used += cost
  }
  return kept
}

export function toDuckMessages(parts) {
  return parts.map((part) => ({ role: part.role, content: [{ type: "text", text: part.text }] }))
}

export function buildHistory(messages, { budget = CONTEXT_BUDGET_CHARS, maxMessage = MAX_MESSAGE_CHARS } = {}) {
  const parts = partsFromMessages(messages)
  const folded = foldSystemIntoFirstUser(parts)
  const merged = mergeAdjacent(folded)
  const trimmed = trimParts(merged, { budget, maxMessage })
  const history = toDuckMessages(trimmed)
  const characters = history.reduce(
    (sum, message) => sum + message.content.reduce((inner, part) => inner + part.text.length, 0),
    0,
  )
  const notes = []
  const images = merged.reduce((sum, part) => sum + part.images, 0)
  const files = merged.reduce((sum, part) => sum + part.files, 0)
  if (images > 0) notes.push(`dropped ${images} image part(s): the anonymous channel cannot upload images`)
  if (files > 0) notes.push(`dropped ${files} file part(s): the anonymous channel cannot upload files`)
  return { history, characters, notes }
}
