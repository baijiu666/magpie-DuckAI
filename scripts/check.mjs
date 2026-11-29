#!/usr/bin/env node

import { readFileSync, readdirSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { commentsIn } from "./comments.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

let gates = 0
let failures = 0
let warnings = 0

function ok(message) {
  gates += 1
  console.log(`✓ ${message}`)
}

function fail(message) {
  failures += 1
  console.error(`✖ ${message}`)
}

function warn(message) {
  warnings += 1
  console.warn(`! ${message}`)
}

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8")
}

function readJson(rel) {
  return JSON.parse(read(rel))
}

const REQUIRED = [
  "index.mjs",
  "package.json",
  "registry-entry.json",
  "README.md",
  "AGENTS.md",
  "HANDOFF.md",
  "ERROR-CODES.md",
  "CHANGELOG.md",
  "LICENSE",
  "src/context.mjs",
  "src/errors.mjs",
  "src/history.mjs",
  "src/images.mjs",
  "src/models.mjs",
  "src/relay.mjs",
  "src/throttle.mjs",
  "src/upstream.mjs",
  "src/usage.mjs",
  "tests/helpers.mjs",
  "tests/challenge.test.mjs",
  "tests/check.test.mjs",
  "tests/errors.test.mjs",
  "tests/history.test.mjs",
  "tests/image.test.mjs",
  "tests/models.test.mjs",
  "tests/plugin.test.mjs",
  "tests/relay.test.mjs",
  "tests/throttle.test.mjs",
  "scripts/check.mjs",
  "scripts/comments.mjs",
  "scripts/probe-image.mjs",
  "scripts/probe-live.mjs",
  "scripts/trust.mjs",
]

const SOURCE_FILES = ["index.mjs", ...readdirSync(join(ROOT, "src")).filter((name) => name.endsWith(".mjs")).map((name) => `src/${name}`)]

const offlineFetch = () => {
  throw new Error("the shape gate must not use the network")
}

for (const rel of REQUIRED) {
  if (existsSync(join(ROOT, rel))) ok(`文件存在：${rel}`)
  else fail(`缺文件：${rel}`)
}
if (failures > 0) {
  console.error(`\n✖ ${failures} 项文件缺失，后面的检查不会可靠，先补齐`)
  process.exit(1)
}

const pkg = readJson("package.json")
if (/^[a-z0-9][a-z0-9-]*$/.test(pkg.name)) ok(`包名是 slug：${pkg.name}`)
else fail(`包名必须是 slug（不能有空格/大写）：${pkg.name}`)

if (/^\d+\.\d+\.\d+/.test(pkg.version)) ok(`版本号是 semver：${pkg.version}`)
else fail(`版本号不是 semver：${pkg.version}`)

if (typeof pkg.description === "string" && pkg.description.length > 10) ok("有包描述")
else fail("package.json 缺 description 或太短")

if (pkg.type === "module") ok("type: module（ESM）")
else fail("package.json 的 type 必须是 module")

if (pkg.main === "./index.mjs" && pkg.exports === "./index.mjs") ok("main 与 exports 都指向 ./index.mjs")
else fail(`main/exports 必须都是 ./index.mjs：${pkg.main} / ${JSON.stringify(pkg.exports)}`)

for (const entry of ["index.mjs", "src", "README.md", "AGENTS.md", "ERROR-CODES.md", "CHANGELOG.md", "LICENSE", "registry-entry.json", "tests", "scripts"]) {
  if (Array.isArray(pkg.files) && pkg.files.includes(entry)) ok(`files 白名单含 ${entry}`)
  else fail(`package.json 的 files 缺 ${entry}（装到用户机器上会少文件）`)
}

const keywords = new Set(pkg.keywords ?? [])
for (const word of ["magpie", "provider"]) {
  if (keywords.has(word)) ok(`keywords 含 "${word}"`)
  else warn(`keywords 缺 "${word}"（Discover 里可能搜不到）`)
}

if (pkg.license === "MIT") ok("license: MIT")
else fail(`license 应为 MIT：${pkg.license}`)

if (/^\^22\.19\.0 \|\| >=24\.0\.0$/.test(pkg.engines?.node ?? "")) ok(`engines.node：${pkg.engines.node}`)
else fail(`engines.node 必须是 "^22.19.0 || >=24.0.0"：${pkg.engines?.node}`)

if (pkg.scripts?.test === "node --test") ok("scripts.test：node --test")
else fail(`scripts.test 必须是 "node --test"：${pkg.scripts?.test}`)

if (pkg.scripts?.check === "node scripts/check.mjs") ok("scripts.check：node scripts/check.mjs")
else fail(`scripts.check 必须是 "node scripts/check.mjs"：${pkg.scripts?.check}`)

if (pkg.repository?.url && pkg.homepage && pkg.bugs?.url) ok("repository / homepage / bugs 齐全")
else warn("缺 repository / homepage / bugs 之一（插件卡片的链接会空）")

const magpieBlock = pkg.magpie ?? {}
if (/^data:image\//.test(magpieBlock.icon ?? "")) ok("magpie.icon 是 data URI")
else fail("magpie.icon 必须是 data URI（否则插件行是灰方块）")

if (Buffer.byteLength(magpieBlock.icon ?? "", "utf8") <= 3 << 19) ok("magpie.icon 体积在上限内")
else fail("magpie.icon 超过 1,572,864 字节上限")

if (typeof magpieBlock.name === "string" && magpieBlock.name.trim()) ok(`magpie.name：${magpieBlock.name}`)
else fail("package.json 缺 magpie.name（卡片标题）")

if (Number.isInteger(magpieBlock.maxConcurrency) && magpieBlock.maxConcurrency >= 1 && magpieBlock.maxConcurrency <= 1000) {
  ok(`magpie.maxConcurrency：${magpieBlock.maxConcurrency}`)
} else {
  fail(`magpie.maxConcurrency 必须是 1..1000 的整数：${magpieBlock.maxConcurrency}`)
}

const registry = readJson("registry-entry.json")
if (registry.package === pkg.name) ok("registry-entry.package 与包名一致")
else fail(`registry-entry.package=${registry.package}，包名=${pkg.name}`)

if (registry.name === magpieBlock.name) ok("registry-entry.name 与 magpie.name 一致")
else fail(`registry-entry.name=${registry.name}，magpie.name=${magpieBlock.name}`)

if (Array.isArray(registry.providers) && registry.providers.length > 0) ok(`registry-entry.providers：${registry.providers.join(",")}`)
else fail("registry-entry.providers 必须是非空数组")

if (registry.summary?.en && registry.summary?.zh) ok("registry-entry 有中英摘要")
else fail("registry-entry 缺 summary.en / summary.zh")

const context = await import(pathToFileURL(join(ROOT, "src/context.mjs")).href)
const models = await import(pathToFileURL(join(ROOT, "src/models.mjs")).href)
const errors = await import(pathToFileURL(join(ROOT, "src/errors.mjs")).href)
const usage = await import(pathToFileURL(join(ROOT, "src/usage.mjs")).href)
const pluginModule = await import(pathToFileURL(join(ROOT, "index.mjs")).href)

if (!Array.isArray(registry.providers) || registry.providers.includes(context.PROVIDER)) ok(`registry-entry 列出了 provider "${context.PROVIDER}"`)
else fail(`registry-entry.providers 缺 "${context.PROVIDER}"`)

if (context.ICON === magpieBlock.icon) ok("两处图标一致（src/context.mjs 与 package.json）")
else fail("两处图标不一致（auth.icon ≠ package.json magpie.icon）")

const exported = Object.entries(pluginModule).filter(([name]) => !name.startsWith("_"))
const functions = exported.filter(([, value]) => typeof value === "function")
if (functions.length === 1) ok(`入口只导出一个插件函数：${functions[0][0]}`)
else fail(`入口应只导出一个插件函数，实际 ${functions.length} 个：${functions.map(([name]) => name).join(",")}`)

if (exported.length === functions.length) ok("入口没有多余的导出（测试助手放 _internal）")
else fail(`入口有非函数导出：${exported.filter(([, value]) => typeof value !== "function").map(([name]) => name).join(",")}`)

const plugin = await functions[0][1](
  { magpie: { option: () => false } },
  { fetch: offlineFetch, discoverFeVersion: false, minGapMs: 0, penaltyBaseMs: 0, penaltyCapMs: 0, clientRejectedFloorMs: 0 },
)

if (typeof plugin.config === "function") ok("有 config 钩子")
else fail("缺 config 钩子（没有它界面不认这个 provider）")

const cfg = {}
await plugin.config(cfg)
const providerCfg = cfg.provider?.[context.PROVIDER]
if (providerCfg) ok(`config 声明了 provider "${context.PROVIDER}"`)
else fail(`config 没声明 provider "${context.PROVIDER}"`)

if (providerCfg) {
  if (Object.keys(providerCfg.models ?? {}).length > 0) ok(`config.models 非空（${Object.keys(providerCfg.models).length} 条）`)
  else fail("config.models 为空（界面会显示 0 models）")
  if (providerCfg.npm === context.SDK) ok(`npm：${providerCfg.npm}`)
  else fail(`provider.npm 应为 ${context.SDK}`)
  if (providerCfg.api === context.BASE) ok(`api：${providerCfg.api}`)
  else fail(`provider.api 应为 ${context.BASE}`)
  if (providerCfg.searches === false) ok("searches: false（匿名通道没有搜索开关）")
  else fail("provider.searches 应为 false")
}

if (plugin.auth?.provider === context.PROVIDER) ok("auth.provider 与 PROVIDER 一致")
else fail("auth.provider 与 PROVIDER 不一致")

if (plugin.auth?.icon === context.ICON) ok("auth.icon 与常量一致")
else fail("auth.icon 与 src/context.mjs 的 ICON 不一致")

if (plugin.auth?.maxConcurrency === 1) ok("auth.maxConcurrency 是 1（串行）")
else warn(`auth.maxConcurrency 不是 1：${plugin.auth?.maxConcurrency}`)

if (plugin.auth?.single === true) ok("single: true（匿名通道只该有一个身份）")
else fail("没有 single: true，用户可以加出多张匿名卡")

if (Array.isArray(plugin.auth?.options) && plugin.auth.options.length > 0) ok(`auth.options 有 ${plugin.auth.options.length} 项`)
else fail("auth.options 为空（用户没有可调项）")
for (const option of plugin.auth?.options ?? []) {
  if (typeof option.key === "string" && typeof option.label === "string" && typeof option.default === "boolean") {
    ok(`option ${option.key} 形状正确`)
  } else {
    fail(`option ${JSON.stringify(option)} 缺 key/label/default`)
  }
}

if (Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length > 0) ok("auth.methods 非空（用户能启用）")
else fail("auth.methods 为空（用户无法启用）")

for (const hook of ["loader", "usage", "refresh"]) {
  if (typeof plugin.auth?.[hook] === "function") ok(`有 auth.${hook}`)
  else fail(`缺 auth.${hook}`)
}

if (typeof plugin["chat.headers"] === "function") ok("有 chat.headers 钩子")
else fail("缺 chat.headers 钩子（x-fe-signals 的会话起点就没了）")

const authFlow = await plugin.auth.methods[0].authorize()
if (authFlow && authFlow.url === "" && authFlow.opened === true) ok("authorize 立刻返回且不弹浏览器")
else warn("authorize 的 url/opened 与匿名通道的预期不同（会弹浏览器）")
if (authFlow && typeof authFlow.callback === "function") {
  const result = await authFlow.callback()
  if (result?.type === "success" && result.access && result.refresh) ok("callback 返回 success + access + refresh")
  else fail("callback 必须返回 {type:'success', access, refresh}（缺 refresh 不会落盘）")
  if (result?.expires === 0) ok("callback 的 expires 是 0（永不过期）")
  else warn(`callback.expires 不是 0：${result?.expires}`)
  if (result?.uid) ok(`callback 的 uid：${result.uid}`)
  else warn("callback 没有 uid，宿主可能拒绝落盘")
  if (result?.accountId) ok(`callback 的 accountId：${result.accountId}`)
  else warn("callback 没有 accountId，卡片标题会退回供应商名")
} else {
  fail("启用的回调链不完整")
}

const providerTable = await plugin.provider.models({}, {})
const staticTable = providerCfg?.models ?? {}
const providerIds = Object.keys(providerTable).sort()
const staticIds = Object.keys(staticTable).sort()

if (providerIds.length > 0) ok(`provider.models 非空（${providerIds.length} 条）`)
else fail("provider.models 为空")

if (staticIds.length > 0) ok(`config.models 非空（${staticIds.length} 条）`)
else fail("config.models 为空")

if (providerIds.join() === staticIds.join()) ok("两张模型表 id 一致")
else fail(`两张模型表 id 不一致：provider=${providerIds.join()} static=${staticIds.join()}`)

if (JSON.stringify(providerTable) === JSON.stringify(staticTable)) ok("两张模型表内容完全一致")
else fail("两张模型表内容不同（同一个 id 的能力位必须同源）")

if (providerIds.join() === models.allModelIds().sort().join()) ok("模型表覆盖了全部运行期 id")
else fail(`模型表与 allModelIds 不一致：provider=${providerIds.join()} runtime=${models.allModelIds().sort().join()}`)

const chatIds = models.allChatModelIds()
if (providerIds.every((id) => models.resolveModel(id))) ok("每个模型 id 都能解析")
else fail(`有模型 id 解析不了：${providerIds.filter((id) => !models.resolveModel(id)).join(",")}`)

for (const [id, entry] of Object.entries(providerTable)) {
  if (entry.id !== id) fail(`${id}: entry.id (${entry.id}) 与键不一致`)
  if (entry.status !== "active") fail(`${id}: status 应为 active`)
  if (entry.free !== true) fail(`${id}: free 应为 true（匿名通道不花钱）`)
  if (!Number.isFinite(entry.limit?.context)) fail(`${id}: limit.context 必须显式写（否则 models.dev 会按同名模型补成 1M）`)
  if (!Number.isFinite(entry.limit?.output)) fail(`${id}: limit.output 必须显式写`)
  if (entry.api?.npm !== context.SDK) fail(`${id}: api.npm 应为 ${context.SDK}`)
  if (entry.api?.url !== context.BASE) fail(`${id}: api.url 应为 ${context.BASE}`)
  if (entry.api?.id !== id) fail(`${id}: api.id 与键不一致`)
  if (entry.toolcall !== false) fail(`${id}: 顶层 toolcall 必须是 false（插件要表达真实能力）`)
  if (entry.tool_call !== false) fail(`${id}: 顶层 tool_call 也必须是 false`)
  if (entry.capabilities?.toolcall !== false) fail(`${id}: capabilities.toolcall 应为 false`)
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    if (typeof entry.capabilities?.input?.[key] !== "boolean") {
      fail(`${id}: capabilities.input.${key} 必须是布尔（省略会被 models.dev 投票带偏）`)
    }
  }
  if (typeof entry.capabilities?.output?.text !== "boolean") fail(`${id}: capabilities.output.text 必须是布尔`)
  if (entry.capabilities?.attachment !== entry.capabilities?.input?.image) {
    fail(`${id}: capabilities.attachment 与 input.image 不一致`)
  }
  if (entry.attachment !== entry.capabilities?.input?.image) fail(`${id}: 顶层 attachment 与 input.image 不一致`)
  if (entry.cost?.input !== 0 || entry.cost?.output !== 0) fail(`${id}: cost 应为 0`)
  if (staticTable[id]?.tool_call !== false) fail(`${id}: config 静态表的 tool_call 应为 false`)
}

if (providerTable[context.IMAGE_MODEL_ID]) ok(`图像模型在表里：${context.IMAGE_MODEL_ID}`)
else fail(`图像模型 ${context.IMAGE_MODEL_ID} 不在表里`)

if (!chatIds.includes(context.IMAGE_MODEL_ID)) ok(`图像模型不在聊天模型集里（${chatIds.length} 个聊天模型）`)
else fail(`图像模型 ${context.IMAGE_MODEL_ID} 不该出现在聊天模型集里`)

for (const id of chatIds) {
  const entry = providerTable[id]
  if (!entry) {
    fail(`聊天模型 ${id} 不在 provider 表里`)
    continue
  }
  if (entry.capabilities.input.image !== false) fail(`${id}: 本通道不能上传，input.image 必须是 false`)
  if (entry.modalities?.output?.join() !== "text") fail(`${id}: modalities.output 应为 ["text"]`)
}

const imageEntry = providerTable[context.IMAGE_MODEL_ID]
if (imageEntry) {
  if (imageEntry.capabilities?.output?.image === true) ok("图像模型声明了 image 输出")
  else fail("图像模型必须声明 capabilities.output.image = true")
  if (imageEntry.capabilities?.output?.text === false) ok("图像模型不声明 text 输出")
  else fail("图像模型不该声明 capabilities.output.text = true")
  if (imageEntry.capabilities?.input?.image === false) ok("图像模型不声明 image 输入（它是生成模型）")
  else fail("生成模型不该声明 input.image")
  if (imageEntry.modalities?.output?.join() === "image") ok("图像模型 modalities.output = [image]")
  else fail(`图像模型 modalities.output 应为 ["image"]：${imageEntry.modalities?.output}`)
}

const CORE_CODES = [
  "invalidRequest",
  "modelNotFound",
  "rateLimited",
  "clientRejected",
  "countryNotSupported",
  "needsHumanChallenge",
  "signInRequired",
  "upstreamUnavailable",
  "upstreamTimeout",
  "upstreamError",
  "internalError",
  "notImplemented",
]
for (const key of CORE_CODES) {
  if (typeof errors.CODES?.[key] === "string") ok(`错误词表：${errors.CODES[key]}`)
  else fail(`CODES 缺 ${key}`)
}

const codeEntries = Object.entries(errors.CODES ?? {})
if (codeEntries.length >= CORE_CODES.length) ok(`错误词表共 ${codeEntries.length} 个码（数字从 CODES 派生，不写死）`)
else fail(`错误词表只有 ${codeEntries.length} 个码，少于必需的 ${CORE_CODES.length} 个`)

const errorDoc = read("ERROR-CODES.md")
for (const [key, value] of codeEntries) {
  if (errorDoc.includes(value)) ok(`ERROR-CODES.md 记录了 ${value}`)
  else fail(`ERROR-CODES.md 没有记录 ${value}（CODES.${key}）`)
}

if (errors.CODES?.clientRejected && errors.CODES?.needsHumanChallenge && errors.CODES.clientRejected !== errors.CODES.needsHumanChallenge) {
  ok("两种 418 是两套状态：客户端/网络被拒 vs 需要人机验证")
} else {
  fail("418 的两种状态必须有各自的码（clientRejected 与 needsHumanChallenge）")
}

const trustScript = existsSync(join(ROOT, "scripts/trust.mjs"))
if (trustScript) {
  ok("scripts/trust.mjs 存在（运维工具，不是运行时依赖）")
  if (errorDoc.includes("scripts/trust.mjs")) ok("ERROR-CODES.md 指向了信任工具")
  else fail("ERROR-CODES.md 没写怎么打开信任窗口（scripts/trust.mjs）")
} else {
  warn("scripts/trust.mjs 还没落地；ERROR-CODES.md 已按计划写了信任窗口的步骤")
}

const BROWSER_IMPORTS = /(?:from|import\()\s*["'](?:playwright|playwright-core|puppeteer|puppeteer-core|selenium-webdriver|chrome-launcher|chrome-remote-interface|jsdom)["']/
let browserImports = 0
for (const rel of SOURCE_FILES) {
  if (BROWSER_IMPORTS.test(read(rel))) {
    browserImports += 1
    fail(`${rel} 引用了浏览器自动化库（插件要在纯 Node 里跑；运维工具才能用浏览器）`)
  }
}
if (browserImports === 0) ok("运行时没有任何浏览器依赖（src 与 index.mjs 都不引浏览器库）")

const dependencyCount = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length
if (dependencyCount === 0) ok("零依赖（package.json 没有 dependencies / devDependencies）")
else fail(`package.json 有 ${dependencyCount} 个依赖，本插件必须是零依赖`)

const RUNTIME_TRUST_IMPORT = /(?:from|import\()\s*["'][^"']*trust\.mjs["']/
let trustImports = 0
for (const rel of SOURCE_FILES) {
  if (RUNTIME_TRUST_IMPORT.test(read(rel))) {
    trustImports += 1
    fail(`${rel} 引用了 scripts/trust.mjs（运维工具不能变成运行时依赖）`)
  }
}
if (trustImports === 0) ok("运行时没有 import 运维脚本（只允许在错误文案里提到它的命令）")

const errorBody = await (await import(pathToFileURL(join(ROOT, "src/errors.mjs")).href)).errorResponse(403, errors.CODES.signInRequired, "x")
if (errorBody.headers.get("x-magpie-sign-in") === "kept") ok("403 自动带 X-Magpie-Sign-In: kept")
else fail("errorResponse 的 403 没带 X-Magpie-Sign-In: kept")

const usageWindow = usage.buildUsageFor()
if (Array.isArray(usageWindow.windows) && usageWindow.windows.length === 1) ok("usage 只有一条窗口")
else fail(`usage.windows 应该是 1 条：${usageWindow.windows?.length}`)
if (Number.isFinite(usageWindow.windows?.[0]?.used)) ok(`usage.windows[0].used 是有限数字：${usageWindow.windows[0].used}`)
else fail("usage.windows[0].used 必须是有限数字（否则卡片显示剩余 100% 并排到最前）")

for (const rel of SOURCE_FILES) {
  const comments = commentsIn(read(rel))
  if (comments.length === 0) ok(`${rel} 没有注释`)
  else fail(`${rel} 有 ${comments.length} 处注释：${comments.map((comment) => `第 ${comment.line} 行`).join("、")}`)
}

const FORBIDDEN = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥"],
  [/\bBearer\s+[A-Za-z0-9._-]{12,}/, "硬编码的 Bearer token"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/\bsk-[A-Za-z0-9]{16,}/, "API key"],
  [/(?:api[_-]?key|secret|password)\s*[:=]\s*["'][^"']{12,}["']/i, "硬编码的凭据"],
  [/(?:TODO|FIXME|XXX placeholder|替换成你的)/, "残留占位符"],
]
const SCANNED = [...SOURCE_FILES, "package.json", "registry-entry.json", "README.md", "AGENTS.md", "HANDOFF.md", "ERROR-CODES.md", "CHANGELOG.md", "scripts/probe-live.mjs", "scripts/probe-image.mjs", "scripts/trust.mjs", "tests/helpers.mjs"]
let secrets = 0
for (const rel of SCANNED) {
  const text = read(rel)
  for (const [pattern, label] of FORBIDDEN) {
    if (pattern.test(text)) {
      secrets += 1
      fail(`${rel} 含${label}（${pattern}）`)
    }
  }
}
if (secrets === 0) ok(`没有密钥、token 或占位符（扫了 ${SCANNED.length} 个文件）`)

const readmeLines = read("README.md").trimEnd().split("\n").length
if (readmeLines <= 60) ok(`README.md 保持精简（${readmeLines} 行）`)
else warn(`README.md 有 ${readmeLines} 行，用户文档应控制在 60 行内`)

if (/^## \d+\.\d+\.\d+ — \d{4}-\d{2}-\d{2}$/m.test(read("CHANGELOG.md"))) ok("CHANGELOG.md 有 `## 版本 — 日期` 标题")
else fail("CHANGELOG.md 缺 `## <version> — <date>` 标题（发布门禁按标题匹配）")

if (read("CHANGELOG.md").includes(`## ${pkg.version} `)) ok(`CHANGELOG.md 有 ${pkg.version} 的条目`)
else fail(`CHANGELOG.md 缺 ${pkg.version} 的条目`)

console.log("")
if (failures > 0) {
  console.error(`✖ ${failures} 项不合格，${warnings} 项警告（共 ${gates + failures} 个检查点）`)
  process.exit(1)
}
console.log(`✓ 全部通过：${gates} 个检查点，${warnings} 项警告`)
