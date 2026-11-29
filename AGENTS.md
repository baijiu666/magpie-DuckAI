# AGENTS.md — magpie-DuckAI 执行者入口

先读这个，再动代码。契约的字段级细节在 `D:\AI\magpie\_research\duckai-contract\plugin-contract.md`。
上游事实在 `D:\AI\magpie\_research\duckai\upstream-spec.md`。

## 一、这个插件的形状

上游是 duck.ai 的匿名网页通道，不是 OpenAI 兼容网关。

```
agent                 magpie 网关                duck.ai 上游
─────                 ───────────                ────────────
model: duckai/x  →  POST /chat/completions  →  GET  /duckchat/v1/status（取校验挑战）
messages[] 数组      SSE 期望                    POST /duckchat/v1/chat（x-vqd-hash-1 + SSE）
                     loader.fetch 接管整条链路   帧：JSON {action,...} 与纯文本增量
```

`index.mjs` 只做装配。实现全在 `src/`。

| 文件 | 负责 |
|---|---|
| `src/context.mjs` | 端点、UA、超时、预算、静态模型表、图标 |
| `src/models.mjs` | 活目录 + 静态回退、`resolveModel`（未知模型必须 404） |
| `src/history.mjs` | OpenAI messages → duck.ai messages（文字 part 数组） |
| `src/relay.mjs` | 上游帧 → OpenAI SSE；帧解析只有 `readFrame` 一个小函数 |
| `src/upstream.mjs` | 校验挑战（node:vm + DOM 影子）、JSA 组装、对话 POST、网络错误归一 |
| `src/errors.mjs` | 错误词表、上游错误分类、`X-Magpie-Sign-In: kept` |
| `src/usage.mjs` | 一条免登录窗口，`used` 必填 |
| `src/throttle.mjs` | 串行闸门 + 最小间隔 + 429/418 冷却 |

## 二、上游事实（2026-11-29 实测）

1. 模型目录：`GET https://duckduckgo.com/duckchat/v1/models`。免登录可用的判据是
   `entityHasAccess === true`。今天是 `gpt-6-luna`、`gpt-5.4-mini`、`claude-haiku-5-5`、
   `mistral-small-2603`、`tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b`。
2. 握手：`GET /duckchat/v1/status` 带 `x-vqd-accept: 1` 回响应头 `x-vqd-hash-1`。
   这个头是 base64 后的**混淆 JS**。在 `node:vm` 里跑它，拿到 `{server_hashes, client_hashes,
   signals, meta}`。对每个 `client_hashes` 做 SHA-256 取 base64，补 `meta.origin/stack/duration`，
   再 base64 整个 JSON，就是对话请求要带的 `x-vqd-hash-1`。
3. 对话：`POST https://duck.ai/duckchat/v1/chat`（status 与目录在 `duckduckgo.com`），带
   `content-type`、`accept: text/event-stream`、`x-vqd-hash-1`、`x-fe-version`、`x-fe-signals`、
   `origin`/`referer` `https://duck.ai` 与 `x-duckai-*` 入口头。成功响应会回一个新的
   `x-vqd-hash-1`，下一轮直接复用，不必每次取 status。
4. 已知错误体：`{"action":"error","status":418,"type":"ERR_CHALLENGE"}`（校验值缺失）、
   `{"type":"ERR_BN_LIMIT","overrideCode":"d0d7"|"8e04"}`（客户端指纹被机器人防护拦住）。
5. 本机代理出口被拦（`ERR_BN_LIMIT`）。同机浏览器直连 duck.ai 可用，所以这是**客户端指纹**问题，
   不是 IP 问题，也不是 `x-fe-version` 过期（实测现取的值与常量一致）。

## 二之二、图像生成（2026-11-30 从 bundle 取证）

没有独立的图像端点，也没有上游图像模型 id。生图就是**同一次对话请求**：

```
POST https://duck.ai/duckchat/v1/chat
body: { model: "gpt-6-luna", messages:[{role:"user",content:[{type:"text",text:"画…"}]}],
        canUseTools: true, canDelegateImageGeneration: true,
        metadata: { toolChoice: { GenerateImage: true } } }   ← 唯一开关
```

1. 只有 `metadata.toolChoice.GenerateImage` 是开关。`toolChoice.ImageGeneration` 是遗留键，
   bundle 里只被写成 `undefined`，从不被读。
2. 头不用改：没有 `x-duckai-delegate-image-generation` 这种头；
   `x-duckai-consent-purposes` 是静态字面量，与是否生图无关。
3. 结果帧三种形状，插件全收：
   - `{action:"success", role:"generated-image", id, result(base64), width, height, format}`
   - `{action:"success", role:"partial-image", ...同上}` —— 按 id 覆盖，最后一张赢
   - `{action:"success", role:"ui-component", name:"generate-image",
      data:{status:"partial"|"success"|"error", b64Image, format:"jpeg"|"png"|"webp", width, height, error?, imageTitle?}}`
4. 错误：`ERR_IMAGE_GENERATION_LIMIT` → 429（沿用 `rate_limited`）；`ERR_IMAGE_PROCESSING` → 502。
   ui-component 里的逐图码是 snake_case `image_generation_limit`。**没有** `ERR_IMAGE_GENERATION`。
5. 上游不能选尺寸/比例/张数：一次一张，尺寸只在结果里回。所以 `n>1`、非 `1024x1024`/`auto`
   的 `size`、`response_format:"url"` 一律 **400**，不静默忽略。
6. 模型 id 是**我们自己的**：`duckai/gpt-image-2-5`（条目 id `gpt-image-2-5`）。
   "GPT Image 2.5" 只是服务端下发的显示名（`imageModelDisplayName`），客户端从不发送它。
   magpie 的 `DrawsID` 判据是**模型 id 含 `image`**（HOOKS.md 十一之三），所以这个 id 能命中，
   请求会落到 `/v1/images/generations`。
7. 聊天接口对图像模型必须回 **400** 并指路 `/v1/images/generations` —— chat 没有图像出口。
8. 图像条目同时在两张表里（`config.models` 与 `provider.models` 必须同 id 集），
   `modalities.output = ["image"]`、`capabilities.output.text = false` 表示它只出图。

## 三、会静默出错的坑

| # | 症状 | 判据 |
|---|---|---|
| 1 | 用户选的模型没跑，答案来自别的模型 | 未知 model 名不能让上游兜底。`resolveModel` 不认识的必须 404，且在任何上游调用之前 |
| 2 | 用户发图，模型说看不到 | 本插件只转发文字。`capabilities.input.image` 一律 `false`，历史里把图片替换成一句说明。不要为了「看起来支持」把布尔改成 true |
| 3 | 校验值被复用一整天，突然全部 418 | 挑战是**每次请求随机**的。不要跨对话请求缓存；失败时重新取一次再试 |
| 4 | 断流、取消后插件宿主进程挂掉 | `reader.cancel()` 可能同步抛，也可能异步 reject。`try/catch` 与 `.catch()` 双保险，并保证读完后不再 cancel |
| 5 | 用户看到「模型不存在」，其实端点写错了 | 不支持的端点回 501，绝不回 404 |
| 6 | 卡片刻度显示「剩余 100%」并把号排到路由最前 | `usage.windows[].used` 必须是有限数字 |
| 7 | 插件行显示灰方块 | `auth.icon` 与 `package.json` 的 `magpie.icon` 必须同值 |
| 8 | 流已经 200 之后出错，用户只看到半句 | 错误只能以 SSE 错误帧补发，随后必须发 `data: [DONE]` |
| 9 | 改了代码重装行为没变 | 同版本号命中 bun 缓存。先升 `package.json` 的 `version` 再装 |
| 10 | 上游把整段 JSON 当正文显示给用户 | 帧解析只从已知字段取文字；JSON 帧一律不进正文 |

## 四、命令

```bash
node --test                  # 本地假上游测试，不联网
node scripts/check.mjs       # 形状自查
node scripts/probe-live.mjs  # 真机打一发（需要可用出口）

magpie plugin add "D:\AI\magpie\magpie-DuckAI"
magpie plugin login duckai 1
```

## 五、改代码的规矩

1. **代码里不写注释**。名字要说明用途，不要写 `a`、`x`、`d`。
2. ESM，零依赖，用 Node 自带 `fetch`。
3. 入口只导出一个函数（插件工厂）。其余放 `_internal` 或 `src/`。
4. 模型能力要诚实：没有的通道不要声称。`toolcall` 两种拼写都写。
5. `limit.context` 与 `limit.output` 必须显式写。省略会被 models.dev 按同名模型补成一百万。
6. 改模型表要同时改 `src/context.mjs` 的回退表，并确认两张表 id 一致。

## 六、还没定的事

- 成功帧的 `message` 形状来自公开实现，标 GUESSED：解析要同时接受顶层字符串与嵌套 content。
- 图片/文件上传端点没有找到，所以本插件不声称支持附件。
- `durableStream` 需要对话公钥，本插件不带它。
