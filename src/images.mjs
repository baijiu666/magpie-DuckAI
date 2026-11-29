import { IMAGE_MODEL_ID, IMAGE_TURN_MODEL } from "./context.mjs"
import { ApiError, CODES } from "./errors.mjs"

export const SUPPORTED_IMAGE_SIZES = Object.freeze(["auto", "1024x1024"])

export const SUPPORTED_IMAGE_FORMATS = Object.freeze(["b64_json"])

export function readImageRequest(body) {
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : ""
  if (!prompt) {
    throw new ApiError("images/generations 需要非空的 prompt", { status: 400, code: CODES.invalidRequest })
  }

  const requestedCount = body?.n === undefined || body?.n === null ? 1 : Number(body.n)
  if (!Number.isInteger(requestedCount) || requestedCount < 1) {
    throw new ApiError(`n 必须是正整数：${String(body?.n)}`, { status: 400, code: CODES.invalidRequest })
  }
  if (requestedCount > 1) {
    throw new ApiError(
      `本通道一次只生一张图（上游每个对话回合只回一张），n=${requestedCount} 不支持；请把 n 写成 1，需要多张就多发几次`,
      { status: 400, code: CODES.invalidRequest },
    )
  }

  const size = body?.size === undefined || body?.size === null ? "auto" : String(body.size)
  if (!SUPPORTED_IMAGE_SIZES.includes(size)) {
    throw new ApiError(
      `本通道不能选尺寸：上游不接受 size，实际尺寸只在结果里回。size=${size} 不支持；请省略 size 或写 ${SUPPORTED_IMAGE_SIZES.join(" / ")}`,
      { status: 400, code: CODES.invalidRequest },
    )
  }

  const responseFormat =
    body?.response_format === undefined || body?.response_format === null
      ? "b64_json"
      : String(body.response_format)
  if (!SUPPORTED_IMAGE_FORMATS.includes(responseFormat)) {
    throw new ApiError(
      `本通道只回 base64：上游不提供图片 URL，也没有附件 id。response_format=${responseFormat} 不支持；请写 b64_json 或省略`,
      { status: 400, code: CODES.invalidRequest },
    )
  }

  const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : IMAGE_MODEL_ID
  return { prompt, model, count: requestedCount, size, responseFormat }
}

export function imageHistoryOf(prompt) {
  return [{ role: "user", content: [{ type: "text", text: String(prompt) }] }]
}

export function imageTurnOptions() {
  return { model: IMAGE_TURN_MODEL, image: true, reasoningEffort: "none" }
}

export function imageResponseBody({ created, images, prompt, revisedPrompt = "" }) {
  const data = images.map((image) => {
    const entry = { b64_json: image.base64 }
    if (image.format) entry.mime_type = image.format === "jpg" ? "image/jpeg" : `image/${image.format}`
    if (image.width && image.height) entry.size = `${image.width}x${image.height}`
    const revised = revisedPrompt || image.title || prompt
    if (revised) entry.revised_prompt = revised
    return entry
  })
  return { created, data }
}
