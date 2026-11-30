# ERROR-CODES —— 错误词表与出口

每个出口都是 `{"error":{"message","type":"upstream_error","code","status"}}`。
宿主只认 `status`（退避 / 换号 / 搁置模型），人只认 `message`。
码表以 `src/errors.mjs` 的 `CODES` 为准；`scripts/check.mjs` 会把每个码对着这个文件查一遍。

| code | status | 上游触发 | 用户看到的建议 |
|---|---|---|---|
| `invalid_request` | 400 | 请求体不是 JSON；`messages` 全空；`ERR_INPUT_LIMIT` / `ERR_SELECTION_INPUT_LIMIT` / `ERR_REFUSAL` / `ERR_BAD_REQUEST`；图像参数越界（`n>1`、非 `auto`/`1024x1024` 的 `size`、`response_format:"url"`） | 改请求本身，别换号 |
| `model_not_found` | 404 | `resolveModel` 不认识这个 id；上游 `ERR_MODEL_*`（模型下线或不再免登录） | 只搁置这个模型，其它模型照用 |
| `rate_limited` | 429 | `ERR_RATE_LIMIT` / `ERR_USER_LIMIT` / `ERR_SERVICE_LIMIT` / `ERR_OUTPUT_LIMIT` / `ERR_CONVERSATION_LIMIT` / `ERR_IMAGE_GENERATION_LIMIT`，或裸 429 限流（裸 418 不算限流，见下面两种 418 表） | 稍后重试 |
| `upstream_client_rejected` | 502 | **客户端/网络不被接受**：`418 ERR_BN_LIMIT`（`9fb9`/`80a6` = 少了 UA 或 `sec-fetch-mode` 这类客户端形状问题；其它 overrideCode = 这条网络还没通过验证） | 先在同一个网络里打开信任窗口（`node scripts/trust.mjs`），再用 `node scripts/probe-live.mjs` 复查。**不是限流、不是额度**，也不要连续重试 |
| `upstream_country_not_supported` | 403 | **地区限制**：`ERR_COUNTRY_NOT_SUPPORTED`，这个出口地区不提供服务 | 换一条能被 duck.ai 服务的线路。这是地区问题，**不是登录问题**：响应**不带** `X-Magpie-Sign-In: kept`，不要摘账号，也别催用户重登 |
| `needs_human_challenge` | 502 | **要人机验证**：`418 ERR_CHALLENGE`，body 带 `cd.p`（九个 tile 的 sha1，3×3「选出含鸭子的方块」）。这是**按「出口 IP + UA」**的一次性验证 | 在同一个网络的桌面 Chrome 里打开 `https://duck.ai/chat`，关掉 Continue 卡片、解一次方块，然后立刻重试。**不是限流**，重试循环没有意义 |
| `sign_in_required` | 403 | 裸 401/403 | 上游某个功能要账号。响应带 `X-Magpie-Sign-In: kept`，不要摘账号 |
| `upstream_unavailable` | 503 | 上游 5xx、`ERR_SERVICE_UNAVAILABLE` / `ERR_SERVICE_OFFLINE` / `ERR_EMPTY_RESPONSE` / `ERR_RESPONSE_PARSING`、连不上、DNS/代理失败 | 可重试，退避或换号 |
| `upstream_timeout` | 504 | 整轮超过 180 秒，或上游请求超时 | 可重试 |
| `upstream_error` | 502 | 无法归类的结果；`409 continuation-restart-required`；图像轮次没回任何图像帧；`ERR_IMAGE_PROCESSING` | 502 **不会**被宿主自动重试 |
| `internal_error` | 502 | 插件自己的 bug（未捕获异常） | 看日志 |
| `not_implemented` | 501 | 打到 `/chat/completions`、`/images/generations`、`/models` 之外的端点 | 明确告诉 agent 该端点没实现 |

## 两种 418 不是一回事

插件的请求只带四个头：`content-type`、`accept: text/event-stream`、`user-agent`、`sec-fetch-mode: cors`。
缺 UA 或少 `sec-fetch-mode` 就是形状门失败；形状没问题但这条 IP 还没被信任，就是信任门。

| 状态 | 上游类型 | 含义 | 该做什么 |
|---|---|---|---|
| `upstream_client_rejected` | `ERR_BN_LIMIT` | 形状不被接受（`80a6` 无 UA / `9fb9` 无 `sec-fetch-mode`），或这条网络还没验证 | 修形状或打开信任窗口；**不要**当成限流 |
| `needs_human_challenge` | `ERR_CHALLENGE`（以及没带错误类型的裸 418） | 这条网络/IP 要求一次性人机验证 | 在浏览器里解一次方块；**不要**循环重试 |

两个都不是配额问题，都不吃指数退避阶梯：一个是人的动作，一个是信任窗口。

## 信任窗口

- 信任是**按出口网络/IP**记的，不是按账号，也没有 cookie。上游在服务端记：通过验证后，
  这台机器上的浏览器和插件（同一个出口）都算可信，**任何传输方式都过**（含纯 Node、含 headless）。
- 打开方式：`node scripts/trust.mjs`。它用 Playwright 启动**系统 Chrome（有头）**，打开
  `https://duck.ai/chat`，人工解一次「选出含鸭子的方块」，之后每 15 秒用一次纯 Node 请求探一次，
  最多 600 秒（`DUCKAI_TRUST_INTERVAL_MS` / `DUCKAI_TRUST_TIMEOUT_MS` 可覆盖）。
  Playwright 从 `D:/AI/magpie/magpie-hub/package.json` 解析，**不写进本仓库的依赖**。
- 插件运行时**不 import 任何浏览器代码**：`scripts/trust.mjs` 是运维工具，不是运行时依赖。
- **换代理节点 = 换网络**：刚打开的窗口立刻作废，浏览器和插件同时失效，要重新验证。
- 插件不执行、不取、不缓存 JSA 校验值：进程内不跑上游下发的 JavaScript。`418 ERR_CHALLENGE`
  只报 `needs_human_challenge`，让用户在同一网络的桌面 Chrome 里解一次，然后重试。

## 图像

- 图像条目的 id `gpt-image-2-5`（对外 `duckai/gpt-image-2-5`）是**我们自己起的**：上游不公布图像模型 id，
  「GPT Image 2.5」只是服务端随结果下发的显示名，客户端从不发送它。图像帧的形状来自前端 bundle 的
  静态取证，不是真机抓包（本插件的出口要先过信任窗口，抓不到）。
- `ERR_IMAGE_GENERATION_LIMIT` → 429 `rate_limited`（与其它限流共用一条退避阶梯）。
- `ERR_IMAGE_PROCESSING` → 502 `upstream_error`（不可重试）。
- 逐图错误码是 snake_case 的 `image_generation_limit`（在 `ui-component` 帧的 `data.error` 里），同样归一成 429。
- 上游没有独立的图像端点：生图是同一次对话请求里 `metadata.toolChoice.GenerateImage` 打开的工具。

## 流已经 200 之后

status 改不了，只能补一帧，然后必须发 `data: [DONE]`：

```json
data: {"error":{"message":"…","type":"upstream_error","code":"upstream_unavailable","status":503}}
```

错误帧之后**不发** `finish_reason`：这一轮没有正常结束。

## 三处容易写错

1. **未知端点用 501，不用 404。** 404 会被宿主当成「模型不存在」。
2. **超时/连不上落 503/504，不落 502。** 502 在宿主语义里不可重试。
3. **地区限制不带 `X-Magpie-Sign-In`。** 403 只有「上游要账号」才带 `kept`；
   `upstream_country_not_supported` 是地区问题，带了标记会让宿主以为登录坏了。
