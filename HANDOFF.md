# HANDOFF.md — 交给下一个执行者

写于 task-3（实现骨架）。范围：`src/`、`index.mjs`、`package.json`、`registry-entry.json`、
`LICENSE`、`.gitignore`、`AGENTS.md`。测试、README、CHANGELOG、ERROR-CODES 与 `scripts/check.mjs`
由 task-4 负责。

## 一、文件

| 文件 | 内容 |
|---|---|
| `index.mjs` | 只做装配：`config` / `auth`（含 options、methods、refresh、loader、usage）/ `provider.models` / `chat.headers`；`_internal` 导出测试用助手 |
| `src/context.mjs` | 端点、UA、超时、字符预算、token 上限、静态模型表、图标 |
| `src/models.mjs` | 活目录归一、静态回退、`resolveModel` / `modelEntry` / 两张表 |
| `src/history.mjs` | messages → duck.ai messages；system 折进第一个 user；附件如实降级成文字说明 |
| `src/relay.mjs` | 帧切分、`readFrame`、OpenAI chunk、`[DONE]`、错误帧 |
| `src/upstream.mjs` | status 握手、`node:vm` 跑挑战、JSA 组装、chat POST、目录拉取、网络错误归一 |
| `src/errors.mjs` | `CODES`、`ApiError`、`errorResponse`、`errorFrame`、`classifyUpstream`、`looksLikeErrorJson` |
| `src/usage.mjs` | 一条「免登录通道」窗口，`used: 0` |
| `src/throttle.mjs` | 可调用的串行闸门，带 `coolDown()` 与 `readyInMs()` |
| `package.json` | name `magpie-duckai`、`magpie.{icon,name,maxConcurrency}`、`engines`、`scripts` |
| `registry-entry.json` | `package` / `name` / `providers` / `summary{en,zh}` |
| `AGENTS.md` | 上游事实、陷阱表、命令、改代码规矩 |

## 二、必须知道的假设

1. **模型表**：静态回退表就是六个免登录模型（目录里 `entityHasAccess === true` 的那批）。
   `config` 与 `provider.models` 都先拉一次活目录；拉失败就用回退表，两张表永远同源。
2. **`resolveModel` 返回模型定义对象**（不是 id 字符串）。`_internal.resolveModel` 同此约定。
3. **`capabilities.input.image` 一律 `false`**。上游 `supportsImageUpload` 是网页端的图片上传通道，
   本插件没有上传端点，也没有文件 part 编码。历史里图片替换成「图片已省略」。
   `IMAGE_UPLOAD_IMPLEMENTED` / `FILE_UPLOAD_IMPLEMENTED` 是 `false`，改成 `true` 之前必须先实现上传。
4. **上下文/输出预算**（`CONTEXT_TOKENS = 30000`、`OUTPUT_TOKENS = 4096`）是**插件自己的**额度，
   由 `CONTEXT_BUDGET_CHARS = 120000` 按 4 字符 ≈ 1 token 折算。上游没有公布 token 上限。
   这两个数不能省：省略会被 models.dev 按同名模型补成一百万。
5. **`reasoning` 能力按目录授予**：有非 `none` 档的模型标 `true`（`gpt-6-luna`、`gpt-5.4-mini`、
   `claude-haiku-5-5`、`tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b`），`mistral-small-2603` 标 `false`。
   task-4 的自查脚本**不要**照抄 DeepAI 的「顶层 reasoning 必须为 false」那条断言。
6. **`toolcall` 恒为 `false`**：本站工具由服务端自己决定，不是 OpenAI tools 通道。
7. **端点**（recon PROVEN）：status 与目录走 `https://duckduckgo.com`；**对话走
   `https://duck.ai/duckchat/v1/chat`**，带 `origin`/`referer` `https://duck.ai`。
   插件选项 `apiBase` 改 status/目录主机，`chatBase` 改对话主机，`siteBase` 改取 fe-version 的主机。
8. **校验值**：每个对话请求用一次，绝不复用同一个值。上一次成功响应回的 `x-vqd-hash-1` 存成
   “已轮换值”，下次请求优先用它（这是客户端行为，也是 recon 的要求）；没有轮换值时才取新挑战。
   挑战脚本执行失败会重新取一只新挑战，最多 3 次（含首次），再失败才报错。
9. **`x-fe-version`**：默认从 `https://duck.ai/` HTML 的 `data-version-tag` + `data-version-sha`
   现取（缓存 24 小时，失败就退回常量），这样前端发版后插件不用跟着改。注入 `fetch` 时默认关闭发现
   （测试不联网），可用 `discoverFeVersion` 强制开关，`feVersion` 可直接写死。
10. **`chat.headers`** 把 `input.sessionID` 写进 `x-duckai-session`，`loader.fetch` 读回它，
    用来给同一会话累计 `x-fe-signals` 的 `start`。
11. **`maxConcurrency` 是 1**：串行闸门 + 最小间隔 2 秒 + 失败退避。
12. **失败退避**（recon 要求）：`429`/`5xx` 走指数退避（基 60 秒、封顶 30 分钟，带抖动）；
    `ERR_BN_LIMIT` 额外把下限提到 30 分钟（全抖动到 60 分钟）。冷却期内请求会被闸门挡住。
13. **凭据**：没有账号。`method: oauth` 只做「启用」，`url: ""` + `opened: true`，
    `callback()` 回 `{type:"success", access, refresh, expires:0, accountId, uid}`，`refresh()` 返回 `undefined`，
    不提供 `checkin`。

## 三、task-6 已按 recon 改掉的事实

1. 对话主机从 `duckduckgo.com` 改为 `duck.ai`，并补齐 `x-fe-signals`、`x-duckai-consent-purposes`、
   `x-duckai-tool-approval`、`x-duckai-continuation`、`x-duckai-response-id` 这些入口 attestation 头。
2. 请求体补上 `canUseWebSearch`、`canUploadFiles`，并**去掉 `durableStream`**（没有对话公钥）。
3. DOM 影子重写：真实类原型（`Element`/`HTMLElement`/`HTMLDivElement`/`HTMLIFrameElement`/
   `HTMLBodyElement`）、`NodeList` 类、`Window` 的 `Symbol.toStringTag`、`style.cssText`、
   `document.body.children` 实时长度、`window.top.document.querySelector('#jsa')`、
   `iframe.srcdoc` + `contentWindow`、`window.parseInt` 等标准全局。
   **12/12 份抓到的挑战全部跑通**（改前 7/12）。
4. 挑战每次对话请求现取；成功响应的轮换值留给下一轮。
5. `418 ERR_BN_LIMIT`（`d0d7` / `8e04`）改为独立错误码 `upstream_client_rejected` + 502 +
   长冷却，不再当成限流，也不再暗示是用户网络问题。
6. `[LIMIT_CONVERSATION]` 加入控制帧标记；`409 continuation-restart-required` 给出明确错误。
7. 新增 `scripts/probe-live.mjs`（真机一发，打印状态、前几帧、归一后的错误）。

## 四、仍然没定的事

1. 成功帧的正文形状仍是 GUESSED：`readFrame` 同时接受顶层 `message` 字符串与嵌套 `content`。
2. 图片/文件上传端点没有找到，所以本插件不声称支持附件。
3. 真实出口的 418 是**客户端指纹**被拦（recon 用同机浏览器对照证明不是 IP 问题）。我们实测
   `x-fe-version` 是当天的正确值，因此 `8e04` 也不是版本过期；Node 复现不出浏览器的 TLS/JA3/
   HTTP2/`sec-*` 指纹。插件能做的是如实报错 + 长冷却。

## 四、图像生成（task-11）

1. 新文件 `src/images.mjs`：`readImageRequest`（校验 prompt / n / size / response_format）、
   `imageHistoryOf`、`imageTurnOptions`、`imageResponseBody`。
2. `src/relay.mjs`：`readImageFrame` + `collectImage`。两种帧形状都认
   （`generated-image`/`partial-image` 的 `result`，以及 `ui-component generate-image` 的 `data.b64Image`）。
   partial 按 id 覆盖，final 赢；`data.status === "error"` 或 `data.error` 转成插件错误。
3. `src/upstream.mjs`：`buildChatBody({ image: true })` 打开 `canUseTools`、
   `canDelegateImageGeneration` 与 `metadata.toolChoice.GenerateImage`；`openChatStream` 透传 `image`。
4. `index.mjs`：`POST /v1/images/generations` 走 `relayImage`（复用同一闸门 / 挑战 / JSA / 冷却），
   `/v1/images/edits` 落到通用 501；聊天接口对图像模型回 400 指路。
5. 入口 id 用 `gpt-image-2-5`（全名 `duckai/gpt-image-2-5`），与其它条目一样不带前缀。
6. 图像条目的上游对话模型固定为 `gpt-6-luna`（`IMAGE_TURN_MODEL`）：bundle 里开生图时模型选择器
   被禁用，新对话用默认模型。这是本实现里唯一需要按上游默认值落定的点。

## 四之二、纯 Node 传输与信任窗口（task-14）

1. **头只剩四个**：`content-type: application/json`、`accept: text/event-stream`、
   `user-agent`（`context.mjs` 的稳定 Chrome UA）、`sec-fetch-mode: cors`。
   `x-vqd-hash-1` / `x-fe-version` / `x-fe-signals` / `x-duckai-*` / `origin` / `referer` **全部不再发**。
2. **JSA 默认不用**。开关只有一个：工厂选项 `jsa: true`。打开后只做「撞到 `ERR_CHALLENGE` 才取一次挑战、
   重试一次」，取不到就按原响应返回，绝不阻断。`buildChallengeHeader` / `runChallenge` 等函数保留
   （DOM 影子与 12 份回归样本仍被测试覆盖），但不再是主路径。
3. **两级门**：形状门（UA + sec-fetch-mode）失败 = `ERR_BN_LIMIT`；信任门（按出口 IP）= 冷 IP 回
   `ERR_CHALLENGE`（3×3 鸭子方块）。解一次后任何传输都过，没有 cookie，实测 ≥7 分钟，TTL 未知。
   换代理节点会让插件和浏览器同时失效。
4. **错误码新增一个**：`needsHumanChallenge = "needs_human_challenge"`（502），`ERR_CHALLENGE` 与
   无类型的 418 都走它；**不重试、不冷却**。`ERR_BN_LIMIT` 仍是 `upstream_client_rejected`（502 + 长冷却），
   文案改指 `scripts/trust.mjs`。`CODES` 现在十一个。
5. **`scripts/trust.mjs`**：操作者工具。用 `createRequire("D:/AI/magpie/magpie-hub/package.json")` 解析
   Playwright（不写进 `package.json`，找不到时退出码 2 并给出安装命令）；开系统 Chrome 有头，
   打开 `https://duck.ai/chat`，点掉 Continue 卡片，**把页面上的 `navigator.userAgent` 原文写进
   `~/.cache/magpie/magpie-duckai-client.json`**，等人解鸭子方块，然后每 15 秒用该 UA 发一次纯 Node 探测，
   拿到 200 或超时退出。**插件运行时绝不 import 任何浏览器代码。**

## 四之三、客户端身份（task-15）

1. 门的键是 **「出口 IP + UA 里的确切客户端身份」**（同一 IP 同一分钟实测：Chrome/158 → 200，
   Chrome/159、Chrome/141、无 Chrome token → `ERR_CHALLENGE e1b9`）。所以 UA 不能写死。
2. `src/identity.mjs` 的优先级：`MAGPIE_DUCKAI_UA` 环境变量 → `trust.mjs` 落盘的身份（仅当其 Chrome 大版本
   与本机当前 Chrome 大版本一致）→ 读 `chrome.exe` 的 `ProductVersion` 取大版本套
   `Chrome/<major>.0.0.0` → `context.mjs` 的 `UA` 常量。缓存 10 分钟，`forgetClientIdentity()` 强制重算。
3. Chrome 自动升级会换掉 UA，等于信任作废：需要重跑 `trust.mjs`。这一条写进了 `ERR_CHALLENGE` 的文案
   （会打印本次发出的 Chrome 版本）与 AGENTS 第九节。
4. 已删除的死件：`buildFeSignals`、`resolveFeVersion` 与 fe-version 缓存（四头传输不再需要）；
   `forgetFeVersion` 保留为 `forgetClientIdentity` 的别名（测试 helper 在重置时按旧名调用）。
5. 轮换挑战不再是无主状态：`jsa: true` 时读一次 `takeRotatedChallenge()`（读后即清），成功后
   `adoptResponseChallenge()` 写回；默认路径既不读也不写。
6. **真机验证（2026-11-30 02:0x，经 127.0.0.1:7890）**：UA 换成从本机 Chrome 158 推导出的
   `Chrome/158.0.0.0` 后，`node scripts/probe-live.mjs` 拿到 **HTTP 200 + 16 帧 + [DONE]**，
   回答「我是由DuckDuckGo提供的AI助手。」（1.4 s）；`node scripts/probe-image.mjs` 拿到
   **1 张 image/jpeg 1024x1024、base64 121040 字节**（14.6 s）。同一出口用 `Chrome/141` 时是
   `ERR_CHALLENGE` —— 所以「门键 = IP + UA」这条在插件里是实测成立的。
7. 测试与自查保持绿：**136 tests / 149 checkpoints**。测试注入 `fetch` 时用 `context.mjs` 的固定
   `UA`（hermetic），只有真实传输才走机器推导，所以测试不受本机 Chrome 版本影响；也可用
   `options.userAgent` 或 `MAGPIE_DUCKAI_UA` 显式指定。

## 五、task-4 必须覆盖

1. `node --test`：假上游（`node:http` 监听 127.0.0.1:0）覆盖 status / models / chat 三条路由，
   挑战源用 `_research/duckai/capture/challenges/challenge-01.js` 这类真源码。
2. 断言：两张表 id 一致且非空；未知模型 404 且 `upstream.requests.length` 不变；未知端点 501；
   流以 `[DONE]` 结束、首帧是 role、错误帧不混进正文；`usage.windows[0].used` 有限；
   选项按 `input.magpie.option(PROVIDER, key)` 实时读；取消不产生 unhandledRejection。
3. `scripts/check.mjs`：照 `magpie-DeepAI/scripts/check.mjs` 的八组，但模型断言按上面第 5、6 条改。
4. `scripts/probe-live.mjs`：真机打一发，打印状态、前几帧与归一后的错误。
5. `README.md`、`CHANGELOG.md`、`ERROR-CODES.md`（`CODES` 里每个值都要有记录）。
   `CODES` 有十个键，比 DeepAI 多一个 `clientRejected: "upstream_client_rejected"`
   （418 `ERR_BN_LIMIT` 用 502 配它）。自查脚本要按这个键集断言。
6. `ERROR-CODES.md` 要写明：错误体是 `{"error":{message,type,code,status}}`；401/403 带
   `X-Magpie-Sign-In: kept`；502 不会被宿主重试。
