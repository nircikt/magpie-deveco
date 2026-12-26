# magpie-deveco

华为 DevEco Code（CodeGenie）的 magpie provider 插件，provider id 为 `deveco`。支持多账号、自动续期、动态模型列表、视觉回退和积分/额度显示，不提供 MCP 工具。

安装：

```powershell
magpie plugin add github:nircikt/magpie-deveco
magpie provider on deveco
magpie plugin login deveco
```

登录支持复用本机 DevEco CLI 登录态（免扫码）、华为账号浏览器登录和 JWT 导入。已登录 CLI 的用户选择第一种即可。安装或切换插件后需重新启用 provider。

验证：`magpie plugin list`、`magpie providers`、`magpie provider test deveco`、`magpie models`、`magpie quota`。

开发检查：`node scripts/check.mjs && node --test index.test.mjs enhanced.test.mjs cli-credential.test.mjs`

需要已完成实名认证的中国大陆华为账号。欧洲时区不支持推理；CLI 与插件共享账号额度，具体模型和额度以华为服务为准。

## 限流与队列

DevEco 按账号限制新会话请求速率，并要求每个聊天轮次结束后调用 `exitSessionQueue` 归还服务端队列槽位。0.3.2 起：

- 同一账号的聊天请求串行执行，并保留 1 秒轮次间隔；
- 正常结束、流式取消、SSE 错误和网络失败都会尝试归还槽位，确认或超时后才放行下一轮；
- 403/429 的 `New session request rate exceeded` 统一归一为 429，并把 `Retry-After` 写回本地闸门；
- 模型目录使用 10 分钟成功缓存、失败退避和单飞去重；额度读取同样单飞并缓存 60 秒；
- 生成请求收到 401 后只刷新凭据，默认不自动重放计费 POST；确需重放时需显式设置 `allowAuthReplay`。

不要与 DevEco CLI 或其他客户端同时高频使用同一华为账号，它们共享同一套服务端会话/队列限制。

## 额度显示（0.3.3 起）

`queryUsageQuota` 返回的 `usage` 是按模型拆开的镜像：每个模型键都报同一个共享池（实测 18 个模型 total/used 完全相同）。插件取池值而不是求和，也不取"第一项"，所以卡片上的总额度不会随模型数量翻倍。窗口里同时给出：

- `limit`：总额度（如 500,000,000 tokens）；
- `amount`：已用绝对值；
- `display`：`22,319,024 / 500,000,000`，宿主 GUI/CLI 直接显示这一行；
- `resetsAt`：`nextResetTime` 换算后的重置时刻。

`credit/query` 目前回 `code 124002`（HTTP 401，积分制未对该账号开通），插件会自动回退到小时/周/月额度窗口，并在 `aside` 里说明原因。

## 首帧错误归一与限流自愈（0.3.3 起）

上游会用 **HTTP 200 + SSE `event: error` 首帧** 表达限流：

```
id: 0
data:
event: error
data: {"error":{"message":"New session request rate exceeded. Please retry later or set up a custom model.","type":"UserSessionLimitExceeded","code":"403"}}
```

旧版本把它当普通流内容，宿主只能显示 `the stream broke off before the model answered`。现在：

- 首帧（含跨分片、`id:` 前缀、多行 `data:`）先判性质再决定是否交给宿主；
- 判定为错误就整条换成 `429` + `Retry-After: 20` + `X-DevEco-Limit: session` + `X-Magpie-Sign-In: kept`，宿主得以退避或换号，账号不会被误标失效；
- 不是首帧、而是流中后到的错误帧，则以带 `status/type` 的流错误事件收场；
- 上游在吐任何内容前关流算断流（502），不再冒充空回答；
- 撞限流前若账本里还有 `exitSessionQueue` 失败过的会话，插件先重放 exit 释放槽位，再退避 1.2 秒原样重试**一次**（响应带 `X-DevEco-Retry: session-slot-once`）；仍失败才回 429。

## 0.3.4 修正

0.3.3 把流包装改成"只在消费者 pull 时读上游"，结果宿主拿到答案就停止读时，EOF 永远到不了，
`exitSessionQueue` 与账号闸门都释放不了，下一轮实测被卡 15 秒。0.3.4 改回"start 即主动读完上游"，
并去掉旧的 5ms `desiredSize` 轮询：既不空转，也不依赖宿主把流读完（新增回归用例
"不消费响应体时 exitSessionQueue 仍被调用，下一轮不被闸门卡住"）。
