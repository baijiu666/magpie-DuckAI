# AGENTS.md — magpie-DuckAI 执行者入口

先读这个，再动代码。契约的字段级细节在 `D:\AI\magpie\_research\duckai-contract\plugin-contract.md`。
上游事实在 `D:\AI\magpie\_research\duckai\upstream-spec.md`。

## 一、这个插件的形状

上游是 duck.ai 的匿名网页通道，不是 OpenAI 兼容网关。

```
agent                 magpie 网关                duck.ai 上游
─────                 ───────────                ────────────
model: duckai/x  →  POST /chat/completions  →  POST /duckchat/v1/chat（四个头 + SSE）
messages[] 数组      SSE 期望                    JSA 默认不发（jsa 开关才用）
                     loader.fetch 接管整条链路   帧：JSON {action,...} 与纯文本增量
```

`index.mjs` 只做装配。实现全在 `src/`。

| 文件 | 负责 |
|---|---|
| `src/context.mjs` | 端点、UA、超时、预算、静态模型表、图标 |
| `src/models.mjs` | 活目录 + 静态回退、`resolveModel`（未知模型必须 404） |
| `src/history.mjs` | OpenAI messages → duck.ai messages（文字 part 数组） |
| `src/relay.mjs` | 上游帧 → OpenAI SSE；帧解析只有 `readFrame` 一个小函数 |
| `src/images.mjs` | `/v1/images/generations` 的入参校验与响应形状 |
| `src/upstream.mjs` | 最小传输（四个头）、可选 JSA（`jsa`）、对话 POST、网络错误归一 |
| `src/identity.mjs` | 客户端 UA：本机 Chrome 版本推导 + `trust.mjs` 落盘的身份 + 缓存/失效 |
| `src/errors.mjs` | 错误词表、上游错误分类、`X-Magpie-Sign-In: kept` |
| `src/usage.mjs` | 一条免登录窗口，`used` 必填 |
| `src/throttle.mjs` | 串行闸门 + 最小间隔 + 失败退避（人机验证不触发冷却） |

## 二、上游事实（2026-11-29 实测）

1. 模型目录：`GET https://duckduckgo.com/duckchat/v1/models`。免登录可用的判据是
   `entityHasAccess === true`。今天是 `gpt-6-luna`、`gpt-5.4-mini`、`claude-haiku-5-5`、
   `mistral-small-2603`、`tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b`。
2. 握手（**只在 `jsa` 开关打开时才走**）：`GET /duckchat/v1/status` 带 `x-vqd-accept: 1` 回响应头
   `x-vqd-hash-1`，是 base64 后的混淆 JS。在 `node:vm` 里跑它，拿到 `{server_hashes, client_hashes,
   signals, meta}`；对每个 `client_hashes` 做 SHA-256 取 base64，补 `meta.origin/stack/duration`，
   再 base64 整个 JSON 当 `x-vqd-hash-1`。这条链路保留但**不是主路径**：纯 Node 不需要它。
3. 对话：`POST https://duck.ai/duckchat/v1/chat`（status 与目录在 `duckduckgo.com`）。
   **纯 Node 只需要四个头**：`content-type: application/json`、`accept: text/event-stream`、
   `user-agent`（任意非空；我们用稳定 Chrome UA）、`sec-fetch-mode: cors`。
   不需要 cookie、`sec-ch-ua`、`x-vqd-hash-1`、`x-fe-version`、`x-fe-signals`、`x-duckai-*`，也不需要 TLS 伪装。
4. 门是**两级**：① 形状（有 UA + `sec-fetch-mode`）不过 → `418 ERR_BN_LIMIT`，**不给人机验证**，
   重试无用；② 信任态，键是 **「出口 IP + UA 里的确切客户端身份」**，冷 IP 回 `418 ERR_CHALLENGE`
   （body 里 `cd.p` 是 3×3 鸭子的 9 个方块 sha1）。在浏览器里解一次 → 该「IP + 该 UA」变可信 →
   Node 直连就 200。实测同一 IP 同一分钟：`Chrome/158.0.0.0` 200，`Chrome/159`、`Chrome/141`、
   `Chrome/1`、无 Chrome token、`node` 全部 `ERR_CHALLENGE e1b9`；curl/Firefox 是 `ERR_BN_LIMIT`。
   **没有 cookie**，实测至少 7 分钟，TTL 未知；换代理节点、或 Chrome 自动升级换掉 UA，窗口都作废。
5. `x-vqd-hash-1`（JSA）**不是必需品**：默认不发。只有开了 `jsa` 开关且上游回 `ERR_CHALLENGE` 时，
   才顺手取一次挑战重试一次；取不到就照原样返回，绝不因为挑战失败挡住一个本来能过的请求。

## 二之一、客户端身份（UA）怎么来

`src/identity.mjs` 按这个顺序定 UA，**没有写死的版本号**：

1. 环境变量 `MAGPIE_DUCKAI_UA`（调试用）。
2. `~/.cache/magpie/magpie-duckai-client.json` —— `scripts/trust.mjs` 引导时从页面读到的
   `navigator.userAgent` 原文；只有它记的 Chrome 大版本与**本机已装 Chrome 的当前大版本一致**时才采用，
   否则视为过期（Chrome 升级 = 信任作废，必须重新引导）。
3. 本机已装 Chrome 的版本：读 `chrome.exe` 的 `VersionInfo.ProductVersion`，取大版本，套
   `Chrome/<major>.0.0.0` 模板（与 Chrome 自己在 UA 里的写法一致）。
4. 都拿不到时退回 `context.mjs` 的 `UA` 常量。

结果缓存 10 分钟；`forgetClientIdentity()` 可强制重算。运行时不 import 任何浏览器代码，UA 只是一个字符串。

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
| 3 | 用户怎么试都 418，以为插件坏了 | 先分两级：`ERR_BN_LIMIT` = 形状/网络没通过（跑 `scripts/trust.mjs`），`ERR_CHALLENGE` = 就在等人解鸭子方块。别当成限流 |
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
node scripts/trust.mjs       # 一次性信任引导：有头 Chrome + 人工解鸭子方块 + 纯 Node 轮询
node scripts/probe-live.mjs  # 真机打一发（需要可用出口）
node scripts/probe-image.mjs # 真机生一张图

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

## 七、测试与自查（task-4）

```bash
node --test              # 135 个测试，本地假上游（node:http 监听 127.0.0.1:0），零网络
node scripts/check.mjs   # 149 个形状检查点，退出码非 0 = 不合规
```

- 测试按模块分文件：`tests/challenge.test.mjs`（握手与挑战）、`models`、`history`、`relay`、
  `errors`、`throttle`、`plugin`（端到端装配）、`image`（`/v1/images/generations`）。
- 所有测试都通过工厂选项注入 `fetch` / `apiBase` / `chatBase` / `siteBase`，并把
  `minGapMs`、`penaltyBaseMs`、`penaltyCapMs`、`clientRejectedFloorMs` 归零；不要用真 sleep 测退避。
- **不要硬编码模型数量**：从 `_internal.allModelIds()` / `src/models.mjs` 的 `allChatModelIds()` 读，
  断言属性（两张表一致、能力位、图像 id 不在聊天集里）而不是数量。加模型时测试不该改。
- 挑战用真源码：默认读 `D:/AI/magpie/_research/duckai/capture/challenges/challenge-*.js`，
  可用环境变量 `MAGPIE_DUCKAI_CHALLENGE_DIR` 覆盖；目录不存在时相关用例自动 skip。
- `scripts/check.mjs` 的十组：文件、包元数据、registry-entry、图标/入口形状、模型表、
  错误词表（也要对得上 `ERROR-CODES.md`）、usage 形状、无注释、无密钥/占位符、CHANGELOG 标题。
  它用离线 `fetch` 桩，跑它不会联网。注释检测器在 `scripts/comments.mjs`，由
  `tests/check.test.mjs` 单独覆盖（含 `accept: "*/*"` 与正则字面量的反例）。
- 推理档（`reasoningEffort`）固定按**该模型授予的档位**取（`index.mjs` 的 `reasoningEffortFor`）：
  授予里有 `none` 就发 `none`，否则发第一个授予档（如 `tinfoil/gpt-oss-120b` 的 `low`）；
  一个档都没授予的模型（如 `mistral-small-2603`）请求里**不带**这个字段 ——
  `tinfoil/gpt-oss-120b` 曾因为被发了 `none` 而回 `400 ERR_BAD_REQUEST`。
  插件不再声明 `auth.options`（0.1.4 起）：没有开关能升档，要改行为只能改目录授予或代码。

## 八、挑战必须一直鲁棒

1. 挑战源码**每次请求随机**，抓到的 12 份真实样本是回归集：`node --test` 会全部过一遍。
   改 `src/upstream.mjs` 的 DOM 影子后必须重跑；一份跑不过就说明影子又缺了什么。
2. 挑战值**不再逐请求获取**。默认路径根本不取挑战；只有 `jsa` 开关打开且真的被 `ERR_CHALLENGE` 拒了，
   才取一次、用一次。不要恢复「每个请求先取挑战」的旧规则。
3. 执行失败要重新取新挑战，最多 3 次（含首次）；不要把「挑战跑不起来」报成网络错误。
4. 不要为了绕过挑战去伪造头或缓存值：上游按请求下发，缓存只会整批 418。

## 九、两级门与信任窗口（怎么对用户说话）

1. **形状门**：`user-agent` 与 `sec-fetch-mode` 缺一不可。缺了 → `418 ERR_BN_LIMIT`
   （`80a6` 无 UA / `9fb9` 无 sec-fetch-mode），**不给人机验证**，重试无用。
2. **信任门**：按「出口 IP + UA 里的确切身份」记的服务端状态，冷 IP 回 `418 ERR_CHALLENGE`
   （`cd.p` = 3×3 鸭子方块）。在桌面 Chrome 里解一次即可；**没有 cookie**，实测至少 7 分钟，TTL 未知。
   换代理节点 = 换 IP，Chrome 升级 = 换 UA —— 两种都会让窗口作废，插件和用户的浏览器同时失效。
   引导脚本 `node scripts/trust.mjs` 会把这次的身份写进 `~/.cache/magpie/magpie-duckai-client.json`。
3. 错误出口固定两条：
   - `418 ERR_CHALLENGE` → 502 `needs_human_challenge`：让用户在同一网络用 Chrome 打开
     `https://duck.ai/chat` 解一次鸭子方块，然后立刻重试。**不重试、不长冷却**。
   - `418 ERR_BN_LIMIT` → 502 `upstream_client_rejected`：客户端形状不被接受或这个网络还没验证，
     指路 `node scripts/trust.mjs`。**绝不循环重试**。
4. 两条都要一行说清「去做什么」，并且说明「不是限流、不是额度、不是账号问题」。
   文档、错误文案、日志三处口径必须一致。

## 十、文档规矩

1. `README.md` 面向用户，约 30 行：一句话说明、功能列表、一条安装命令、一句话用法、自检、License。
   不要写端点、字段、内部实现。
2. `ERROR-CODES.md` 是**唯一的错误口径**：十二个码、上游触发、用户建议都要有；新增码先改它。
   `scripts/check.mjs` 会把 `CODES` 的每个值对着这个文件查一遍，数字从 `CODES` 派生，不要写死。
3. `CHANGELOG.md` 标题必须是 `## <version> — <date>`，且与 `package.json` 的 version 同名。
4. 注释：**代码里不写注释**（`index.mjs` 与 `src/` 都在查）。`scripts/check.mjs` 的检测器会跳过
   字符串与正则字面量（`accept: "*/*"` 这类不会误报），所以别靠「藏进字符串」绕过去。
