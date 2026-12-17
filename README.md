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
