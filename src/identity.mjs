import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  CHROME_PATHS,
  IDENTITY_CACHE_MS,
  IDENTITY_FILE,
  UA,
  UA_TEMPLATE,
} from "./context.mjs"

const ENVIRONMENT_UA = "MAGPIE_DUCKAI_UA"

let cachedIdentity = null

function cacheFile() {
  return join(homedir(), ".cache", "magpie", IDENTITY_FILE)
}

function readPersistedIdentity() {
  try {
    const raw = readFileSync(cacheFile(), "utf8")
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.userAgent === "string" && parsed.userAgent.trim()) {
      return {
        userAgent: parsed.userAgent.trim(),
        chromeMajor: String(parsed.chromeMajor ?? ""),
        savedAt: Number(parsed.savedAt) || 0,
        source: "persisted",
      }
    }
    return null
  } catch {
    return null
  }
}

function chromeMajorOf(filePath) {
  const command = `(Get-Item -LiteralPath '${filePath}').VersionInfo.ProductVersion`
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  })
  const major = /^(\d+)\./.exec(String(output).trim())?.[1] ?? ""
  return major ? String(Number(major)) : ""
}

function installedChromeMajor() {
  for (const candidate of CHROME_PATHS) {
    if (!existsSync(candidate)) continue
    try {
      const major = chromeMajorOf(candidate)
      if (major) return { chromeMajor: major, chromePath: candidate }
    } catch {
      continue
    }
  }
  return { chromeMajor: "", chromePath: "" }
}

function composeUserAgent(chromeMajor) {
  return UA_TEMPLATE.replace("%MAJOR%", String(chromeMajor))
}

export function forgetClientIdentity() {
  cachedIdentity = null
}

export function forgetFeVersion() {
  forgetClientIdentity()
}

export function clientIdentity({ now = Date.now, force = false } = {}) {
  const environment = String(process.env[ENVIRONMENT_UA] ?? "").trim()
  if (environment) {
    return { userAgent: environment, chromeMajor: "", source: "environment", stale: false, checkedAt: now() }
  }

  if (!force && cachedIdentity && now() - cachedIdentity.checkedAt < IDENTITY_CACHE_MS) return cachedIdentity

  const installed = installedChromeMajor()
  const persisted = readPersistedIdentity()
  const installedMajor = installed.chromeMajor
  const persistedMajor = persisted?.chromeMajor ?? ""
  const installedCurrent = installedMajor !== "" && persistedMajor !== "" && installedMajor === persistedMajor

  if (persisted && installedCurrent) {
    cachedIdentity = {
      userAgent: persisted.userAgent,
      chromeMajor: persistedMajor,
      source: "persisted",
      stale: false,
      checkedAt: now(),
    }
    return cachedIdentity
  }

  if (installedMajor) {
    cachedIdentity = {
      userAgent: composeUserAgent(installedMajor),
      chromeMajor: installedMajor,
      source: "installed",
      stale: persisted !== null,
      checkedAt: now(),
    }
    return cachedIdentity
  }

  if (persisted) {
    cachedIdentity = { ...persisted, stale: true, checkedAt: now() }
    return cachedIdentity
  }

  cachedIdentity = {
    userAgent: UA,
    chromeMajor: "",
    source: "fallback",
    stale: false,
    checkedAt: now(),
  }
  return cachedIdentity
}

export function currentUserAgent(options) {
  return clientIdentity(options).userAgent
}

export function describeClientIdentity(options) {
  const identity = clientIdentity(options)
  const version = /Chrome\/([\d.]+)/.exec(identity.userAgent)?.[1] ?? "unknown"
  return { ...identity, chromeVersion: version }
}
