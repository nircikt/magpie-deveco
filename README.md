# 华为 DevEco Code（magpie 反代插件）

把华为 **DevEco Code（CodeGenie）** 的免费内置模型（`GLM-5.3`、`DeepSeek-V4.1-Flash-1017` 等）接入 [magpie](https://usemagpie.ai/docs/zh/plugins)，provider id 为 `deveco`。协议对齐本机 DevEco Code CLI **0.3.1-stable**，三种登录方式任选。

## 功能特性

- **三种登录方式（支持多账号）**
  - **复用本机 CLI 登录态（免扫码）**：读取 `~/.local/share/deveco/auth.json` + `~/.config/deveco/token.enc`，经 KEK→DEK 两层 AES-256-GCM 解密得到 bearer / 长期 JWT；已在 CLI 扫码登录过就能直接用，**无需再扫一次**。全程不打印明文 token、不写回凭据文件。
  - **华为账号浏览器登录**：在 `127.0.0.1`（`10101` / `34567–34570`）回调，自动拉起华为授权页。
  - **导入 JWT Token**：无头/远程环境直接粘贴 JWT（或含 `jwtToken` 的 JSON）。
- **自动无感续期**：长期 JWT 到期前 5 分钟自动续期；流式请求遇 401 刷新后按会话幂等重试一次（带 `X-Magpie-Retry` 审计头）；非流式计费 POST **绝不重放**，避免双倍计费。
- **协议真值对齐 0.3.1**：`Authorization: Bearer <136 字符 access>`、`lang: en`、`Chat-Id` / `Session-Id` / `x-deveco-session` / `x-deveco-task` / `x-deveco-client: deveco-code@0.3.1-stable` / `User-Agent: deveco/0.3.1-stable`；`Accept` 按端点绑定（流式 `text/event-stream`、非流式 `application/json`，错配上游回 406）。
- **动态模型列表**：从 `/codeGenie/modelConfig` 拉取账号实际可用模型、上下文窗口、推理档位与多模态能力，过滤黑名单模型。`capabilities.input/output` 五类模态布尔写全，避免宿主回退 models.dev 误判能力。静态兜底只放实测存在的 `GLM-5.3` / `DeepSeek-V4.1-Flash-1017`。
- **OpenAI 兼容修正**：`developer`→`system`、对象 `tool_choice`→`"required"` 并收窄 tools、`max_completion_tokens`→`max_tokens` 且按上限钳制、`chat_template_kwargs.enable_thinking` 使推理走 `reasoning_content`、清理历史残留 `</think>`；纯文本模型遇图自动路由视觉模型，历史旧图替换为 `[图片]`。
- **错误归一**：`OverLimitRequestBody`（JSON/400/413/SSE 流内）→ 标准 `context_length_exceeded`；**200 + JSON 业务错误信封**（如 `model_not_found`）按 content-type 分路归一为真实 HTTP 状态，不再被当正文吞；额度限流带 `Retry-After`。
- **SSE 健壮性**：真实 data 帧才续期空闲看门狗（120s），`: ping` keepalive 不算产出；未终止事件 1MiB 护栏；错误帧打断流；EOF tail 冲刷；中断/取消透传 abort 并释放队列。
- **会话与队列**：结合 `chat.headers` 固定 `Chat-Id` / `Session-Id`，每轮结束或流中断后调用 `exitSessionQueue` 释放服务端并发槽。
- **用量显示**：优先 `codeGenie/credit/query` 积分余额，未开通则回退 `queryUsageQuota`（时/周/月额度），`used` 为 0–100 百分比且带有限数守卫。

## 安装

```bash
magpie plugin add github:nircikt/magpie-deveco
magpie provider on deveco
magpie plugin login deveco    # 选「复用本机 DevEco CLI 登录态」即可免扫码
magpie quota
```

> `magpie plugin add/rm/off/on` 会把 provider 置为 off，**必须随后执行 `magpie provider on deveco`**，否则请求全部 404。

本地目录调试：`magpie plugin add "<本目录绝对路径>"`。

## 注意事项

- 需要**中国大陆华为账号**且已**完成实名认证**；欧洲时区由插件本地拦截返回 451（与 CLI 一致，不产生上游流量）。
- 免扫码路线依赖本机同用户的 DevEco CLI 凭据文件；CLI 与插件共享同一账号额度池。
- 官方免费额度与限流以华为当时公告为准；插件不缓存明文 token，不写死任何密钥。

## 测试

```bash
node --test index.test.mjs enhanced.test.mjs cli-credential.test.mjs
```

MIT 许可证，Copyright (c) 2026 nircikt。本仓库为独立实现与独立维护线，不含第三方署名与派生历史。
