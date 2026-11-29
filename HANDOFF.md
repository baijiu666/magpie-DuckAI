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
7. **端点**：目录用 `https://duckduckgo.com/duckchat/v1/models`；status 与 chat 的**主机**待
   recon（task-6）确认后再定，目前都走 `https://duckduckgo.com`。
8. **挑战缓存**：模块级一份 `x-vqd-hash-1`，TTL 5 分钟，成功对话响应回的新值会覆盖它。
   task-6 会改成每次对话请求都取新挑战。
9. **`chat.headers`** 把 `input.sessionID` 写进 `x-duckai-session`，`loader.fetch` 读回它，
   用来给同一会话累计 `x-fe-signals` 的 `start`。
10. **`maxConcurrency` 是 1**：上游按出口 IP 拦截，并发只会更快被拦。
11. **凭据**：没有账号。`method: oauth` 只做「启用」，`url: ""` + `opened: true`，
    `callback()` 回 `{type:"success", access, refresh, expires:0, accountId, uid}`，`refresh()` 返回 `undefined`，
    不提供 `checkin`。

## 三、已知缺口（task-6 / recon）

1. 十份真实挑战有 5 份在当前 DOM 影子上抛错（`querySelector` / `toString` 相关）。
   影子需要真实类原型与 NodeList。失败时要重取一次新挑战再试。
2. 成功帧的正文形状是 GUESSED：`readFrame` 同时接受顶层字符串与嵌套 `content` part 数组。
3. 对话主机、`x-fe-version` 取值、`durableStream` 是否要发，按 recon spec 定。
4. `ERR_BN_LIMIT` 现在归 429 `rate_limited`；recon 建议单独一个错误码并给更长冷却。

## 四、task-4 必须覆盖

1. `node --test`：假上游（`node:http` 监听 127.0.0.1:0）覆盖 status / models / chat 三条路由，
   挑战源用 `_research/duckai/capture/challenges/challenge-01.js` 这类真源码。
2. 断言：两张表 id 一致且非空；未知模型 404 且 `upstream.requests.length` 不变；未知端点 501；
   流以 `[DONE]` 结束、首帧是 role、错误帧不混进正文；`usage.windows[0].used` 有限；
   选项按 `input.magpie.option(PROVIDER, key)` 实时读；取消不产生 unhandledRejection。
3. `scripts/check.mjs`：照 `magpie-DeepAI/scripts/check.mjs` 的八组，但模型断言按上面第 5、6 条改。
4. `scripts/probe-live.mjs`：真机打一发，打印状态、前几帧与归一后的错误。
5. `README.md`、`CHANGELOG.md`、`ERROR-CODES.md`（`CODES` 里每个值都要有记录）。
6. `ERROR-CODES.md` 要写明：错误体是 `{"error":{message,type,code,status}}`；401/403 带
   `X-Magpie-Sign-In: kept`；502 不会被宿主重试。
