# 在这台 Mac 上配置 FeishuCodex

请直接完成可执行的检查和配置。需要扫码、登录、系统授权或确认账号时，请本人在本机操作。没有本机执行权限时，明确说明限制，按当前步骤引导本人操作。不要索取、打印或转发密钥、令牌、验证码、授权链接、二维码或完整配置。

## 先检查

找到用户实际安装的 `/Applications/FeishuCodex.app` 或 `$HOME/Applications/FeishuCodex.app`，将对应的绝对路径赋给 `APP`。若两处都有，先确认使用哪一份。仅运行来源可信的副本。

```bash
BIN="$APP/Contents/MacOS/FeishuCodex"
codesign --verify --deep --strict "$APP" && "$BIN" --setup-status
```

签名校验失败就停止，不要重签或绕过系统安全检查。只读诊断可能需要约 30 秒，请等到返回 JSON。若 `busy` 或 `online` 为真，保留现有连接和任务，不重启、不重新绑定。在线与否不能判断回调配置是否已发布。若 `configured` 为真且 `enabled` 为假，保持暂停，等本人点击启动。若已启用但离线，先检查问题列表，没有冲突时用 `open "$APP"` 启动已安装的应用，等自动重连后再验收。

## 按缺项处理

1. 根据 `nodeReady`、`codexReady` 和 `issues` 区分路径、版本和登录问题。优先复用本机程序，路径未识别时在应用设置中指定。确实缺失时，在已有授权范围内通过 [Node.js 官网](https://nodejs.org/en/download) 安装兼容的 20.3 或更高版本，通过 [OpenAI 官方指引](https://developers.openai.com/codex/cli/) 安装 Codex。未登录时请本人完成 `codex login`。飞书 CLI 已内置，无需升级全局版本。
2. 查看 `profile`。若为 `missing`，本机尚无飞书配置，不能据此认定用户没有机器人。启动引导前先检查可用的本人应用。已有可用机器人时，请本人在引导里选「绑定已有机器人」，只在本机安全输入框填入应用凭证。若 `profile` 为 `conflict`、`needsReview` 为真或归属不明确，停止自动绑定，保留原有应用和账号。不要删除、覆盖配置或另开长连接。
3. 环境就绪、没有冲突且尚未绑定本机时，运行 `"$BIN" --setup`。引导会按需继续登录和绑定。确认没有可复用机器人时，才由本人点「新建机器人」。请本人在官方页面确认账号和授权范围，再核对本机工作区。不要在引导期间另行初始化或切换账号。每人使用独立机器人和自己的 Codex。
4. 若 `feishuReady` 为假，按 `issues` 排查网络、钥匙串和应用权限。有已授权的飞书管理工具时，先核对应用归属及已有权限，按需补齐下列配置。涉及扩权、发布或组织审批时，先向本人说明用途并取得相应授权。飞书后台需启用机器人，选择长连接并订阅 `im.message.receive_v1`。另在「回调配置」里用长连接订阅新版「卡片回传交互」`card.action.trigger`，发布应用版本后用 `/测试审批` 确认按钮能使卡片状态更新。接收私聊需要 `im:message.p2p_msg:readonly`，发送需要 `im:message:send_as_bot`，传回文件另需 `im:resource`。本人登录使用 `contact:user.base:readonly`，飞书 CLI 还会请求 `offline_access`。按组织要求完成审核和发布。

## 验收

引导完成后再次运行 `"$BIN" --setup-status`，若本机授权还在进行，请等本人完成，不要重复启动引导。修复缺项后重新检查，必要时再次启动引导。分别报告依赖、飞书权限、本机绑定 `configured` 和连接 `online` 的实际状态及剩余阻碍。请本人私聊机器人发送 `/状态` 检查收发，再发一条只读任务验证 Codex。未观察到回复就标明尚未验证。未经明确授权不要代发测试消息。
