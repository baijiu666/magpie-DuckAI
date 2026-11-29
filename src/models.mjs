import {
  BASE,
  CATALOGUE_STALE_MS,
  CONTEXT_TOKENS,
  FILE_UPLOAD_IMPLEMENTED,
  IMAGE_MODEL_ID,
  IMAGE_MODEL_NAME,
  IMAGE_UPLOAD_IMPLEMENTED,
  MODELS,
  OUTPUT_TOKENS,
  SDK,
} from "./context.mjs"

export const KNOWN_IDS = Object.freeze(MODELS.map((definition) => definition.id))

export const IMAGE_DEFINITION = Object.freeze({
  id: IMAGE_MODEL_ID,
  name: IMAGE_MODEL_NAME,
  provider: "duck",
  imageUpload: false,
  files: false,
  efforts: Object.freeze([]),
  imageOnly: true,
})

const FALLBACK_BY_ID = new Map(MODELS.map((definition) => [definition.id, definition]))

let liveDefinitions = []

let liveFetchedAt = 0

function grantedEffortsOf(catalogueEntry) {
  const access = Array.isArray(catalogueEntry.reasoningEffortAccess) ? catalogueEntry.reasoningEffortAccess : []
  if (access.length > 0) {
    return access
      .filter((item) => item && item.entityHasAccess === true)
      .map((item) => String(item.id ?? ""))
      .filter(Boolean)
  }
  const supported = Array.isArray(catalogueEntry.supportedReasoningEffort)
    ? catalogueEntry.supportedReasoningEffort
    : []
  return supported.map((item) => String(item)).filter(Boolean)
}

function definitionFromCatalogue(catalogueEntry) {
  const id = String(catalogueEntry?.id ?? "").trim()
  if (!id) return null
  if (catalogueEntry?.entityHasAccess !== true) return null
  const fileTypes = Array.isArray(catalogueEntry.supportedFileTypes) ? catalogueEntry.supportedFileTypes : []
  return {
    id,
    name: String(catalogueEntry.name ?? id),
    provider: String(catalogueEntry.provider ?? ""),
    imageUpload: catalogueEntry.supportsImageUpload === true,
    files: fileTypes.includes("application/pdf"),
    efforts: Object.freeze(grantedEffortsOf(catalogueEntry)),
  }
}

export function adoptLiveCatalogue(payload, { now = Date.now() } = {}) {
  const list = Array.isArray(payload?.models) ? payload.models : []
  const adopted = []
  for (const catalogueEntry of list) {
    const definition = definitionFromCatalogue(catalogueEntry)
    if (definition) adopted.push(definition)
  }
  if (adopted.length === 0) return currentDefinitions()
  liveDefinitions = adopted
  liveFetchedAt = now
  return currentDefinitions()
}

export function catalogueIsStale({ now = Date.now() } = {}) {
  if (liveDefinitions.length === 0) return true
  return now - liveFetchedAt >= CATALOGUE_STALE_MS
}

export function currentDefinitions() {
  const chatDefinitions = liveDefinitions.length > 0 ? liveDefinitions : MODELS
  return [...chatDefinitions, IMAGE_DEFINITION]
}

export function chatDefinitions() {
  return liveDefinitions.length > 0 ? liveDefinitions : MODELS
}

export function allModelIds() {
  return currentDefinitions().map((definition) => definition.id)
}

export function allChatModelIds() {
  return chatDefinitions().map((definition) => definition.id)
}

export function isImageOnly(definition) {
  return definition?.imageOnly === true
}

export function normaliseModelId(rawModel) {
  let id = String(rawModel ?? "").trim()
  if (!id) return ""
  id = id.replace(/^duckai\//i, "").replace(/^duck\.ai\//i, "")
  return id
}

export function resolveModel(rawModel) {
  const id = normaliseModelId(rawModel)
  if (!id) return null
  if (id === IMAGE_DEFINITION.id) return IMAGE_DEFINITION
  const live = liveDefinitions.find((definition) => definition.id === id)
  if (live) return live
  if (liveDefinitions.length > 0) return null
  return FALLBACK_BY_ID.get(id) ?? null
}

export function modelSupportsImage(definition) {
  return IMAGE_UPLOAD_IMPLEMENTED === true && definition?.imageUpload === true
}

export function modelSupportsFiles(definition) {
  return FILE_UPLOAD_IMPLEMENTED === true && definition?.files === true
}

export function modelName(definition) {
  return String(definition?.name ?? definition?.id ?? "")
}

export function grantedEfforts(definition) {
  return Array.isArray(definition?.efforts) ? definition.efforts : []
}

export function modelEntry(definition) {
  if (isImageOnly(definition)) {
    return {
      id: definition.id,
      name: modelName(definition),
      api: { id: definition.id, url: BASE, npm: SDK },
      status: "active",
      free: true,
      limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
      modalities: { input: ["text"], output: ["image"] },
      attachment: false,
      toolcall: false,
      tool_call: false,
      reasoning: false,
      capabilities: {
        temperature: false,
        reasoning: false,
        toolcall: false,
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: false, image: true },
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    }
  }
  const imageReceivable = modelSupportsImage(definition)
  const reasoningGranted = grantedEfforts(definition).some((effort) => effort !== "none")
  const input = { text: true, image: imageReceivable, audio: false, video: false, pdf: false }
  return {
    id: definition.id,
    name: modelName(definition),
    api: { id: definition.id, url: BASE, npm: SDK },
    status: "active",
    free: true,
    limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
    modalities: { input: imageReceivable ? ["text", "image"] : ["text"], output: ["text"] },
    attachment: imageReceivable,
    toolcall: false,
    tool_call: false,
    reasoning: reasoningGranted,
    capabilities: {
      temperature: true,
      reasoning: reasoningGranted,
      toolcall: false,
      attachment: imageReceivable,
      input,
      output: { text: true },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function staticModelTable() {
  const table = {}
  for (const definition of currentDefinitions()) {
    const entry = modelEntry(definition)
    table[entry.id] = entry
  }
  return table
}

export function providerModelTable() {
  const table = {}
  for (const definition of currentDefinitions()) {
    const entry = modelEntry(definition)
    table[entry.id] = entry
  }
  return table
}
