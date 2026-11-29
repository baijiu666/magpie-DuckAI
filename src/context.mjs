export const PROVIDER = "duckai"

export const PROVIDER_NAME = "Duck.ai"

export const SITE = "https://duck.ai"

export const API_BASE = "https://duckduckgo.com"

export const BASE = API_BASE

export const CHAT_BASE = "https://duck.ai"

export const SDK = "@ai-sdk/openai-compatible"

export const UA_TEMPLATE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%MAJOR%.0.0.0 Safari/537.36"

export const UA = UA_TEMPLATE.replace("%MAJOR%", "141")

export const CHROME_PATHS = Object.freeze([
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
])

export const IDENTITY_FILE = "magpie-duckai-client.json"

export const IDENTITY_CACHE_MS = 600_000

export const STATUS_PATH = "/duckchat/v1/status"

export const MODELS_PATH = "/duckchat/v1/models"

export const CHAT_PATH = "/duckchat/v1/chat"

export const FE_VERSION = "serp_20261127_173856_ET-b96135e3ffc6ec5f3a03c3d2882c84a16b5a950c"

export const CHAT_TIMEOUT_MS = 180_000

export const HANDSHAKE_TIMEOUT_MS = 20_000

export const CATALOGUE_TIMEOUT_MS = 20_000

export const CATALOGUE_STALE_MS = 600_000

export const CHALLENGE_TIMEOUT_MS = 1_000

export const CHALLENGE_ATTEMPTS = 3

export const MINIMUM_GAP_MS = 2_000

export const RATE_LIMIT_BASE_MS = 60_000

export const RATE_LIMIT_CAP_MS = 1_800_000

export const CLIENT_REJECTED_FLOOR_MS = 1_800_000

export const MAX_MESSAGE_CHARS = 30_000

export const CONTEXT_BUDGET_CHARS = 120_000

export const CONTEXT_TOKENS = 30_000

export const OUTPUT_TOKENS = 4_096

export const IMAGE_UPLOAD_IMPLEMENTED = false

export const FILE_UPLOAD_IMPLEMENTED = false

export const SESSION_HEADER = "x-duckai-session"

export const IMAGE_MODEL_ID = "gpt-image-2-5"

export const IMAGE_MODEL_NAME = "GPT Image 2.5"

export const IMAGE_TURN_MODEL = "gpt-6-luna"

export const CHALLENGE_HEADER = "x-vqd-hash-1"

export const MODELS = Object.freeze([
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    provider: "openai",
    imageUpload: true,
    files: true,
    efforts: Object.freeze(["none", "low"]),
  },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 mini",
    provider: "openai",
    imageUpload: true,
    files: true,
    efforts: Object.freeze(["none", "low"]),
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    provider: "anthropic",
    imageUpload: true,
    files: true,
    efforts: Object.freeze(["none", "low"]),
  },
  {
    id: "mistral-small-2603",
    name: "Mistral Small 4",
    provider: "mistral",
    imageUpload: false,
    files: false,
    efforts: Object.freeze([]),
  },
  {
    id: "tinfoil/gpt-oss-120b",
    name: "gpt-oss 120B",
    provider: "tinfoil",
    imageUpload: false,
    files: false,
    efforts: Object.freeze(["low"]),
  },
  {
    id: "tinfoil/gemma4-31b",
    name: "Gemma 4 31B",
    provider: "tinfoil",
    imageUpload: true,
    files: false,
    efforts: Object.freeze(["none", "low"]),
  },
])

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjMwIiBmaWxsPSIjREU1ODMzIi8+PGNpcmNsZSBjeD0iNTIiIGN5PSI1NCIgcj0iMjIiIGZpbGw9IiNGRkZGRkYiLz48Y2lyY2xlIGN4PSI2MCIgY3k9IjQ4IiByPSI0IiBmaWxsPSIjREU1ODMzIi8+PHBhdGggZD0iTTcyIDYwIDEwNCA0NiA3NCA3NFoiIGZpbGw9IiNGRkM1NDIiLz48cGF0aCBkPSJNMjggMTA0YzQtMTggMTgtMzAgMzQtMzBzMzAgMTIgMzQgMzBaIiBmaWxsPSIjRkZGRkZGIiBvcGFjaXR5PSIuOSIvPjwvc3ZnPg=="
