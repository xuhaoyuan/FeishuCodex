# 构建 FeishuCodex

面向 Apple 芯片 Mac，最低系统版本为 macOS 13。保留源码包中 `mac/` 与 `feishu-codex/` 两个同级目录。以下命令从包含这两个目录的源码根目录运行。

## 编译

安装 Xcode 或 Command Line Tools、Node.js 22 及以上版本（运行应用最低 20.3，测试需要 22 或更新版本）和 npm。构建需要飞书官方 `@larksuite/cli@1.0.0` 的 macOS arm64 可执行文件及许可证。为避免更改全局 CLI，可在临时目录安装这个版本。

```bash
tools="$(mktemp -d /private/tmp/feishu-tools.XXXXXXXX)"
out="$(mktemp -d /private/tmp/feishu-build.XXXXXXXX)"
npm install --prefix "$tools" @larksuite/cli@1.0.0
LARK_DIR="$tools/node_modules/@larksuite/cli" BUILD_DIR="$out" bash mac/build.sh
echo "$out"
```

如果已全局安装该版本，直接运行 `bash mac/build.sh` 即可。`LARK_DIR` 默认指向 `$(npm root -g)/@larksuite/cli`，`BUILD_DIR` 默认在 `/private/tmp` 下新建临时目录。请在构建后将 `FeishuCodex.app` 复制到「应用程序」再启动。

脚本对飞书助手程序和主应用做本地临时签名并校验。分发给同事前，建议用公司 Developer ID 签名并完成 Apple 公证。此脚本不包含公证步骤。

## 首次运行

1. 每台 Mac 都需要可用的 Node.js 和已登录本人账号的 Codex CLI。应用内置飞书 CLI，可在设置中检查程序路径。
2. 在「一句话配置」中复制指令给本机 AI，或选择「直接在本机配置」。先查可复用的个人机器人，确认没有再创建。已有唯一应用时沿用该应用。多应用或多用户配置会停止自动绑定，请勿删除已有配置来重试。
3. 确认飞书后台已启用机器人和长连接，订阅 `im.message.receive_v1`。另在「回调配置」里用长连接订阅新版「卡片回传交互」`card.action.trigger`，发布应用版本后用 `/测试审批` 确认按钮能使卡片状态更新。需开通 `im:message.p2p_msg:readonly`、`im:message:send_as_bot`。如需传回文件，另开通 `im:resource`。根据所在组织要求完成权限审批及版本发布。
4. 核对本人账号和工作区后点击「绑定并启动」。每人使用独立的 App ID，不要把账号、凭据或已绑定的本机配置打进分发包。同一个机器人只保留一个长连接实例。

## 验证

运行 `bash mac/test.sh`，需要 macOS 图形登录环境。测试覆盖模拟消息、子进程、状态报告、独立剪贴板和界面尺寸。构建与本地测试均无法验证真实授权、飞书收发及 Codex 端到端执行。

在自己的机器人私聊中发送 `/状态` 检查收发，再用测试工作区验证一条只读任务。升级 Codex 或飞书 CLI 后，重新核验历史会话接续及命令审批，确认拒绝审批后命令未执行。


## AI 配置入口

随包安装的 `Contents/Resources/AI-SETUP.md` 是完整配置规则。主程序支持 `--setup-prompt` 输出通用指令，`--setup-status` 查询本机依赖、机器人权限及服务心跳，`--setup` 请求打开本机交互引导。最后一项仅支持标准安装路径。授权和新绑定必须由本人确认。

## 应用内更新

应用从 [GitHub 最新正式版](https://github.com/xuhaoyuan/FeishuCodex/releases/latest/download/appcast.xml) 获取更新清单。默认每天检查一次，也可在「设置」中关闭自动检查或点「检查更新」。下载和安装由用户确认。版本比较使用递增的 `CFBundleVersion`。

构建脚本从 Sparkle 官方 Release 下载 2.11.0，校验 SHA-256 与代码签名，保留框架签名并附带许可证。可用 `SPARKLE_CACHE_DIR` 指定下载缓存目录。首次构建需联网。普通构建和测试无需发布私钥。

### 维护者发布正式版

1. 更新 `mac/Info.plist` 的 `CFBundleShortVersionString` 和 `CFBundleVersion`，保持现有更新源、公钥、应用标识。版本号使用三段式，构建号严格递增。
2. 运行 `bash mac/test.sh`，确认测试通过，再提交并推送源码。使用存有原有密钥的发布 Mac 运行 `bash mac/release.sh`。脚本读取钥匙串中的专用 EdDSA 密钥，检查公钥一致，重新构建应用，对 DMG 与更新清单签名并验证，最后打印产物目录。
3. 用与版本一致的标签（例如 `v1.3.0`）新建 GitHub Release 草稿，上传同一次生成的 DMG、`appcast.xml` 和 `SHA256SUMS`。核对资产后发布为最新正式版。发布后检查签名与下载地址，用旧版本实测升级。只发布标签或缺少清单时，客户端无法更新。

不要在提交、构建日志或发布文件中包含私钥。独立分发的派生版本需要使用自己的密钥、更新源及应用标识。Sparkle 签名用于校验更新清单与安装包，Apple Developer ID 签名与公证需要另外办理。
