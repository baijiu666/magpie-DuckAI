# CHANGELOG

## 0.1.0 — 2026-11-30

首个版本。把 duck.ai 的匿名对话通道接进 magpie。

- **免登录**：只有一条「无需登录 · 直接启用」，`authorize()` 立刻返回（不弹浏览器、不等待）。
- **6 个免登录模型**：`gpt-6-luna`、`gpt-5.4-mini`、`claude-haiku-5-5`、`mistral-small-2603`、
  `tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b`；全部 `free: true`，目录里 `entityHasAccess` 为假的不列。
- **校验挑战**：`GET /duckchat/v1/status` 的 `x-vqd-hash-1` 是 base64 混淆 JS，在 `node:vm` 里跑出
  `{server_hashes, client_hashes, signals, meta}`，每个 `client_hashes` 做 SHA-256 再 base64 组装；
  抓到的 12 份真实挑战全部跑通。挑战每次请求现取，成功响应回的轮换值留给下一轮，失败最多重取 3 次。
- **流式**：上游 SSE 帧（`{action,...}` 与纯文本增量）→ OpenAI SSE；`[PING]`、`[CHAT_TITLE:…]`、
  `[LIMIT_CONVERSATION]` 等控制帧不进正文，`[DONE]` 收尾。断流补错误帧后再补 `[DONE]`。
- **多轮**：真实保留 user/assistant；system 折进第一条 user；历史预算 120,000 字符。
- **不传附件**：本通道只转发文字，`capabilities.input.image` 一律 `false`，聊天里的图片/文件替换成一句说明。
- **图像生成**：`POST /v1/images/generations`，模型条目的 id 是我们自己的 `gpt-image-2-5`（上游不发布图像模型 id），
  一次一张、base64 返回；聊天接口对它回 400 并指路图像端点。
- **错误语义**：机器人防护 `418 ERR_BN_LIMIT` 归成 502 `upstream_client_rejected`（不是限流）；
  其它限流 429、模型下线 404、要求登录 403 + `X-Magpie-Sign-In: kept`、5xx 503、超时 504。
- **串行闸门**：`maxConcurrency` 为 1，最小间隔 2 秒，失败按 60 秒起指数退避、封顶 30 分钟。
- **显式声明 30,000 tokens 上下文 / 4,096 输出**：不写会被 models.dev 按同名模型补成 1,000,000。
- **自检**：`node --test`（139 个测试，全部本地假上游，零网络）与 `node scripts/check.mjs`（138 个形状检查点）。
