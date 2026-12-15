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
