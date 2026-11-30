# CHANGELOG

## 0.1.7 — 2026-12-01

- 清理 `scripts/check.mjs` 对已删除 `src/usage.mjs` 的引用；免登录插件不再要求 `usage` 钩子。

## 0.1.6 — 2026-12-01

- 串行闸门改成每个插件实例一份：同一进程里的两个实例不再互相覆盖最小间隔与退避状态。

## 0.1.5 — 2026-12-01

- 删除匿名额度的假进度条。免登录通道没有额度，不再返回 `used: 0` 的「免登录通道」窗口。

## 0.1.4 — 2026-11-30

- 去掉插件选项：不再声明 `auth.options`，页面只剩账号与模型列表；推理档固定按目录授予的快速档（有 `none` 用 `none`，否则第一个授予档，空授予不发字段）。

## 0.1.3 — 2026-11-30

- 插件图标换成 Duck.ai 官方 `favicon-96x96.png`（`data:image/png;base64`，11 862 字符，`package.json` 与 `src/context.mjs` 同一字符串），不再用手绘鸭子 SVG。
- `auth.options` 收成一个「推理模式」开关，说明缩到一行；删除冗余的 `reasoning_medium`（授予集合逻辑已经会取最高的非 `none` 档）。

## 0.1.2 — 2026-11-30

- 地区限制独立成码：`ERR_COUNTRY_NOT_SUPPORTED` → 403 `upstream_country_not_supported`，不再归一成
  `sign_in_required`，响应也不带 `X-Magpie-Sign-In: kept`（地区问题不是登录问题）。
- 推理档按模型授予的档位取：默认取该模型的快速档（有 `none` 就 `none`，否则第一个授予档）；
  开推理后取最高的非 `none` 档；一个档都没授予（如 `mistral-small-2603`）时请求里**不带** `reasoningEffort` 字段。

## 0.1.1 — 2026-11-30

- config 钩子不再依赖网络：静态模型表立即返回，目录刷新移到 `auth.models()` 等容许延迟的路径，3 秒超时 + 3.5 秒硬截止，失败静默回退。
- 客户端 UA 改为按本机已装 Chrome 推导，`trust.mjs` 落盘的身份优先；Chrome 升级即信任作废。
- 传输改为纯 Node 四头配方（`content-type`、`accept`、`user-agent`、`sec-fetch-mode`），JSA 降级为可选开关；新增错误码 `needs_human_challenge`。
- 新增图像入口 `duckai/gpt-image-2-5` → `/v1/images/generations`；`/v1/images/edits` 501，聊天面对图像模型 400。
- 修复旋转挑战死状态、relay `terminal` 标志、声明与请求的 reasoning 不一致等问题。

## 0.1.0 — 2026-11-30

首个版本。把 duck.ai 的匿名对话通道接进 magpie。

- **免登录**：只有一条「无需登录 · 直接启用」，`authorize()` 立刻返回（不弹浏览器、不等待）。
- **6 个免登录模型**：`gpt-6-luna`、`gpt-5.4-mini`、`claude-haiku-5-5`、`mistral-small-2603`、
  `tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b`；全部 `free: true`，目录里 `entityHasAccess` 为假的不列。
- **纯 Node 传输**：`POST /duckchat/v1/chat` 只需要四个头（`content-type`、
  `accept: text/event-stream`、`user-agent`、`sec-fetch-mode: cors`）；不需要 cookie、`sec-ch-ua`、
  `x-vqd-hash-1`、`x-fe-version`、`x-fe-signals`，也不需要 TLS 伪装。
- **JSA 可选**：工厂开关 `jsa`（默认关）。被 `418 ERR_CHALLENGE` 拒时取一次校验挑战重试一次；
  取不到就照原样报错，绝不因为挑战失败挡住一个本来能过的请求。抓到的 12 份真实挑战仍全部跑通。
- **两级门**：形状门 → `418 ERR_BN_LIMIT`（`80a6` 无 UA / `9fb9` 无 `sec-fetch-mode`）；
  信任门 → `418 ERR_CHALLENGE`（按出口 IP 的一次性人机验证，3×3 鸭子方块，无 cookie）。
  两者都不当限流：分别是 502 `upstream_client_rejected` 与 502 `needs_human_challenge`。
- **信任引导**：`scripts/trust.mjs` 用有头系统 Chrome 打开 duck.ai 让人解一次验证，之后每 15 秒
  用纯 Node 探一次、最多 600 秒；Playwright 从 hub 的 `package.json` 解析，不增加本仓库依赖。
  插件运行时**不 import 任何浏览器代码**。
- **流式**：上游 SSE 帧（`{action,...}` 与纯文本增量）→ OpenAI SSE；`[PING]`、`[CHAT_TITLE:…]`、
  `[LIMIT_CONVERSATION]` 等控制帧不进正文，`[DONE]` 收尾。断流补错误帧后再补 `[DONE]`。
- **多轮**：真实保留 user/assistant；system 折进第一条 user；历史预算 120,000 字符。
- **不传附件**：本通道只转发文字，`capabilities.input.image` 一律 `false`，聊天里的图片/文件替换成一句说明。
- **图像生成**：`POST /v1/images/generations`，模型条目的 id 是我们自己的 `gpt-image-2-5`
  （上游不发布图像模型 id，「GPT Image 2.5」只是服务端下发的显示名），一次一张、base64 返回；
  聊天接口对它回 400 并指路图像端点。
- **错误语义**：限流 429、模型下线 404、要求登录 403 + `X-Magpie-Sign-In: kept`、5xx 503、超时 504；
  两种 418 各有一个 502 码，都不用指数退避。
- **串行闸门**：`maxConcurrency` 为 1，最小间隔 2 秒，失败按 60 秒起指数退避、封顶 30 分钟。
- **显式声明 30,000 tokens 上下文 / 4,096 输出**：不写会被 models.dev 按同名模型补成 1,000,000。
- **自检**：`node --test`（136 个测试，全部本地假上游，零网络）与
  `node scripts/check.mjs`（148 个形状检查点）。
