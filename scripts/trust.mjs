#!/usr/bin/env node
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PLAYWRIGHT_HOME = "D:/AI/magpie/magpie-hub/package.json"
const IDENTITY_FILE = "magpie-duckai-client.json"
const CHAT_ENDPOINT = "https://duck.ai/duckchat/v1/chat"
const CHAT_PAGE = "https://duck.ai/chat"
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
let activeUserAgent = USER_AGENT
const POLL_TIMEOUT_MS = Number(process.env.DUCKAI_TRUST_TIMEOUT_MS || 600_000)
const POLL_INTERVAL_MS = Number(process.env.DUCKAI_TRUST_INTERVAL_MS || 15_000)

function loadPlaywright() {
  const scopedRequire = createRequire(PLAYWRIGHT_HOME)
  try {
    return scopedRequire("playwright")
  } catch (error) {
    console.error(`找不到 Playwright。本脚本从 ${PLAYWRIGHT_HOME} 解析依赖，不写进 package.json。`)
    console.error(`请先在 magpie-hub 里装：cd D:/AI/magpie/magpie-hub && npm i -D playwright`)
    console.error(`原始错误：${error?.message ?? error}`)
    process.exit(2)
  }
}

async function probeOnce() {
  const startedAt = Date.now()
  let response
  try {
    response = await fetch(CHAT_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        "user-agent": activeUserAgent,
        "sec-fetch-mode": "cors",
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: [{ type: "text", text: "say only: pong" }] }],
        canUseTools: true,
        reasoningEffort: "none",
      }),
    })
  } catch (error) {
    return { status: 0, body: `network error: ${error?.message ?? error}`, elapsedMs: Date.now() - startedAt }
  }
  const body = await response.text().catch(() => "")
  return { status: response.status, body, elapsedMs: Date.now() - startedAt }
}

function summarize(body) {
  const trimmed = String(body ?? "").trim()
  if (!trimmed) return "(empty)"
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed
}

function describeFailure(status, body) {
  if (status === 418 && /ERR_CHALLENGE/.test(body)) return "还在等人机验证：请在浏览器里解完鸭子方块"
  if (status === 418 && /ERR_BN_LIMIT/.test(body)) return "客户端形状被拒：确认 UA 与 sec-fetch-mode 都在（本脚本已带），或换个代理节点"
  if (status === 0) return "连不上上游：检查代理是否在跑"
  return `上游回了 HTTP ${status}`
}

const { chromium } = loadPlaywright()

const browser = await chromium.launch({ channel: "chrome", headless: false })
const context = await browser.newContext({ userAgent: USER_AGENT })
const page = await context.newPage()

console.log("1) 打开 https://duck.ai/chat（系统 Chrome，有头）")
await page.goto(CHAT_PAGE, { waitUntil: "domcontentloaded" })

const browserUserAgent = await page.evaluate(() => navigator.userAgent).catch(() => "")
if (browserUserAgent) {
  activeUserAgent = browserUserAgent
  const chromeMajor = /Chrome\/(\d+)\./.exec(browserUserAgent)?.[1] ?? ""
  const file = join(homedir(), ".cache", "magpie", IDENTITY_FILE)
  try {
    mkdirSync(join(homedir(), ".cache", "magpie"), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ userAgent: browserUserAgent, chromeMajor, savedAt: Date.now() }, null, 2)}\n`)
    console.log(`   已记录本次客户端身份（Chrome ${chromeMajor || "?"}）：${file}`)
  } catch (error) {
    console.error(`   记不下身份文件（${error?.message ?? error}）；插件仍会用推导出的 UA。`)
  }
}

const consentSelectors = [
  'button:has-text("Continue")',
  'button:has-text("Accept")',
  'button:has-text("I agree")',
  '[data-testid="consent-accept"]',
]
for (const selector of consentSelectors) {
  try {
    const button = page.locator(selector).first()
    if (await button.isVisible({ timeout: 1500 })) {
      await button.click({ timeout: 3000 })
      console.log(`   已点掉同意卡片（${selector}）`)
      break
    }
  } catch {
    continue
  }
}

console.log("2) 请在浏览器窗口里发一句话；如果出现「选出所有含鸭子的方块」，把人机验证解完。")
console.log("   （信任窗口按出口 IP 记，没有 cookie；换代理节点会让它作废。）")
console.log(`3) 之后本脚本每 ${Math.round(POLL_INTERVAL_MS / 1000)} 秒用一次纯 Node 请求探一次，最多 ${Math.round(POLL_TIMEOUT_MS / 1000)} 秒。`)

const deadline = Date.now() + POLL_TIMEOUT_MS
let verified = false
while (Date.now() < deadline) {
  const probe = await probeOnce()
  if (probe.status === 200) {
    verified = true
    console.log(`\n✓ 信任窗口已打开（HTTP 200，${probe.elapsedMs} ms）。`)
    console.log("  现在插件可以直接跑：node scripts/probe-live.mjs")
    console.log("  Node 端只带 content-type / accept / user-agent / sec-fetch-mode，不需要 x-vqd-hash-1。")
    break
  }
  console.log(`   … ${describeFailure(probe.status, probe.body)} | ${summarize(probe.body)}`)
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
}

await context.close().catch(() => {})
await browser.close().catch(() => {})

if (!verified) {
  console.error("\n✗ 超时：信任窗口没有打开。确认浏览器和人机验证都完成，然后重跑本脚本。")
  process.exit(1)
}
