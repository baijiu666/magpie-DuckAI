# magpie-DuckAI

把 **duck.ai** 的匿名对话通道接进 [magpie](https://usemagpie.com)：不用注册、不用 API key。

## 功能

- **6 个免登录模型**：GPT-6 Luna、GPT-5.4 mini、Claude Haiku 5.5、Mistral Small 4、gpt-oss 120B、Gemma 4 31B。
- **OpenAI 兼容**：标准 `messages`、SSE 流式、多轮与 system 提示词都照常。
- **免费**：没有账号、没有额度、没有 API key。
- **图像生成**：本插件里叫 `duckai/gpt-image-2-5`，一次一张，返回 base64。
- **不传附件**：本通道只转发文字，聊天里的图片和文件会替换成一句说明。

## 安装

```bash
magpie plugin add github:baijiu666/magpie-DuckAI
```

## 使用

作为 magpie 插件加载后，在 provider 列表里选择 **Duck.ai**，点「无需登录 · 直接启用」即可对话。

## 说明

- 图像入口的 id 是**我们自己起的**：上游不公布图像模型 id，「GPT Image 2.5」只是服务端随结果
  下发的显示名。图像帧的形状来自前端 bundle 的静态取证，不是真机抓包 —— 本插件的出口会被上游的
  机器人防护拦下，原因与处理见 `ERROR-CODES.md`。
- 聊天接口对图像模型回 400：图像只能走 `/v1/images/generations`。

## 自检

```bash
node --test
node scripts/check.mjs
```

## License

MIT
