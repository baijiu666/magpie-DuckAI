# magpie-DuckAI

把 **duck.ai** 的匿名对话通道接进 [magpie](https://usemagpie.com)：不用注册、不用 API key。

## 功能

- **6 个免登录模型**（GPT-6 Luna、Claude Haiku 5.5、Mistral、gpt-oss、Gemma 等）；OpenAI 兼容：
  标准 `messages`、SSE 流式、多轮、system 提示词都照常。
- **图像生成** `duckai/gpt-image-2-5`：一次一张，返回 base64。
- **纯 Node**：零依赖、不装浏览器，插件本身不 import 任何浏览器代码。
- **不传附件**：聊天里的图片和文件会替换成一句说明。

## 第一次使用

上游按**出口网络/IP**记一次性人机验证，先跑一次：

```bash
node scripts/trust.mjs
```

系统 Chrome 会打开 duck.ai，解一次「选出含鸭子的方块」即可；之后插件在纯 Node 里直连。
换代理节点 = 换网络，验证作废，要重跑一次。

## 安装

```bash
magpie plugin add github:baijiu666/magpie-DuckAI
```

## 使用

在 provider 列表里选择 **Duck.ai**，点「无需登录 · 直接启用」。

## 两个 418 别当限流

`needs_human_challenge` = 在等你解验证；`upstream_client_rejected` = 形状或网络没过，先跑 `trust.mjs`。
两者都不是限流、不是额度、不是账号问题；完整码表见 `ERROR-CODES.md`。

## 说明

图像入口的 id 是**我们自己起的**（上游不公布图像模型 id，「GPT Image 2.5」只是服务端下发的显示名）；
图像帧形状来自前端 bundle 的静态取证，不是真机抓包。

## 自检

在仓库根目录运行：

```bash
node --test
node scripts/check.mjs
```

## License

MIT
