# 构建 AgentLink 1.11.0

本次发布为 1.11.0（构建号 30）。本地构建和生成更新包都不会上传文件。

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

如果已全局安装该版本，直接运行 `bash mac/build.sh` 即可。`LARK_DIR` 默认指向 `$(npm root -g)/@larksuite/cli`，`BUILD_DIR` 默认在 `/private/tmp` 下新建临时目录。请在构建后将 `AgentLink.app` 复制到「应用程序」再启动。

脚本默认对飞书助手程序和主应用做本地临时签名并校验。更新已有专用签名的本机版本时，先将 `AGENTLINK_LOCAL_CERT_SHA1` 设为原签名证书公开的 40 位 SHA-1 指纹，再运行构建或打包脚本。脚本从登录钥匙串使用对应的签名身份，将主应用的签名要求绑定到应用标识和叶证书。找不到指定证书时构建会停止。安装前请用 `codesign -d -r-` 核对新旧版本的指定要求，并核对叶证书的 SHA-256 指纹。分发给同事前，建议用公司 Developer ID 签名并完成 Apple 公证。此脚本不包含公证步骤。

## 首次运行

每台 Mac 需安装 Node.js 并用本人账号登录所选智能体。Codex 使用本机 Codex CLI。Antigravity 使用支持 `agy acp --sandbox --disable-telemetry` 和 `agy login --status` 的 [Antigravity CLI](https://antigravity.google/docs/cli/acp/)。安装包附带飞书 CLI、Sparkle 和本地语音解码器 [silk-wasm 3.7.1](../feishu-codex/vendor/silk-wasm/NOTICE.md)。前两者的许可证位于应用内的 `Contents/Resources/Licenses`，解码器的许可证与来源说明位于 `Contents/Resources/Bridge/vendor/silk-wasm`。

在首页「添加渠道」中选择微信或飞书，进入「连接设置」。已有渠道卡片时，「添加渠道」位于右上角。两个渠道可以单独绑定，或同时运行。选好智能体后，可先点「复制指令给 AI」，粘贴给能操作本机的 AI 协助安装和配置。也可通过以下步骤手动接入。若应用找不到本机程序，点齿轮进入「全局设置」，在「程序路径」选定渠道，再点「检测依赖」。操作步骤见[使用指南](../GUIDE.md)。

- **个人微信**　选择智能体，点「扫码绑定微信」。手机需要支持微信 ClawBot。本人扫码并在手机确认，验证码仅输入本机窗口。核对账号尾号后点「绑定并启动」。微信通过 iLink 长轮询接收本人私聊，支持文字、图片、语音和文件，无需配置飞书或安装 OpenClaw。
- **微信成员**　绑定主账号后，到「微信 → 连接设置 → 微信成员」点「添加成员」。填写称呼，工作区名称可自定，留空时按称呼生成。点「生成二维码」。由成员本人用自己的微信扫码确认，核对尾号后点「绑定并启动」。成员只用本机 Codex 登录与额度。详见[成员权限](../GUIDE.md#添加微信成员)。
- **飞书**　选择智能体，点「直接在本机配置」。优先复用本人已有的机器人，确认无可用机器人后才新建。保留原有配置，多账号冲突时由本人核对。开通 `im:message.p2p_msg:readonly` 和 `im:message:send_as_bot`，文件回传另需 `im:resource`。用长连接订阅 `im.message.receive_v1` 和新版卡片回调 `card.action.trigger`，按组织要求审批并发布应用。核对账号与应用尾号后点「绑定并启动」。同一机器人只运行一个长连接实例。

绑定后只聊天可直接发消息。首页展示已启用的渠道，并保留需要修复的卡片。点卡片进入「连接设置」「工作区」或「最近活动」。手动暂停后，从「添加渠道」恢复原连接。

## 运行方式和数据

- 飞书使用 `main.mjs`，微信使用 `wechat-main.mjs`。每个微信账号和飞书各有独立进程，监控父进程，并分别维护心跳、活动记录、中断请求、消息去重及会话状态。微信进程收到有效轮询回复才报告已连接。授权过期时以状态码 23 退出，需本人重新扫码。
- 微信授权保存在 macOS 登录钥匙串。主程序通过标准输入管道一次性传入微信进程，避免凭据出现在参数、环境变量或普通设置文件中。微信偏好和独立运行目录位于 `~/Library/Application Support/FeishuCodex/wechat/`。不要将用户数据、运行日志、会话、游标或授权材料打入分发包。
- 主账号使用原有配置。成员配置和专属目录分别位于 `wechat/members/<UUID>/settings.json` 和 `wechat/members/<UUID>/workspace/`，每个成员单独保存钥匙串授权和运行状态。移除成员会停止其服务，删除本机绑定和钥匙串授权，保留专属工作区文件。
- 飞书和微信主账号共用工作区清单和磁盘文件，默认目录都是 `~/Projects/FeishuWorkspace`。`~` 表示当前 Mac 用户的个人文件夹。移除项目影响两个渠道的清单，保留磁盘文件、历史对话和已有的系统权限。
- 父程序将同一个 `AGENTLINK_LOCK_DIR` 交给所有渠道和成员进程，按目录的设备号和文件号计算锁名。其他账号占用同一目录时拒绝新任务，不排队、不重放。该限制不覆盖外部编辑器或其他程序。
- 每个账号独立记住当前目录，自动续聊按账号、智能体和项目区分。飞书和微信主账号的 `/会话` 可选择同目录下智能体可见的本机历史。成员只能列出自己的会话。重新绑定微信后使用新的本机对话关联。
- 本机切换由目标渠道的进程处理。主应用把进程号、时间和项目索引写入该渠道的 `project-request.json`。在线且空闲的进程校验请求，并通过 `health.json` 回报结果。验证切换时以实际回报的当前工作区为准。

### 微信成员权限

- 默认 `private` 仅有专属工作区。开启「开放其他工作区」后使用 `shared`，自动同步主账号现有和新增的所有可共享目录，排除应用数据目录及其上下级路径。
- 两种模式都通过 `member.mjs` 校验本机 Codex 配置和临时会话，禁用联网搜索、外部工具和提权。`member-command.mjs` 通过 macOS `sandbox-exec` 仅在当前目录执行允许的文本与文件命令，可改删文件，命令不能联网。无法核实保护时停止，不回退到常规 Codex。微信收发和模型调用仍需要联网。
- 「与主账号相同权限」启用 `owner` 并自动开启共享。常规 Codex 可执行命令，可能读写项目外文件，仅适合完全信任的人。关闭共享同时收回主账号权限。成员权限或可用项目清单变更后回到专属目录，重新开始对话。

## 电源管理

接电防休眠默认关闭。启用渠道且由交流电源供电时，可同时持有 `PreventUserIdleSystemSleep` 和 `PreventSystemSleep` 两种 IOKit 请求。应用不申请显示器常亮，不修改系统睡眠配置。收到供电或温度变化后重新判断，暂停全部渠道或退出时释放。用 `pmset -g assertions` 核对本进程持有和释放的请求。合盖实测需要在目标设备和实际外设环境进行。

## 验证

飞书、微信主账号和获主账号权限的微信成员使用 Codex 时采用 `approvalPolicy=on-request`，保留 `workspace-write` 沙箱和网络限制。飞书由本人确认。微信默认由本人确认，也可在私聊设置 `/自动审批`，由 Codex 的 `auto_review` 审核符合条件的操作。文件外发仍需本人确认。沙箱内改删工作区文件可能无需逐次确认。若本机不接受预期策略，停止本次任务。

微信 Antigravity 优先协商 ACP 的 `auto` 模式，必须确认 CLI 提供该选项并核实返回值。若无法确认，切回 `default`，无法恢复则在提交任务前停止。飞书 Antigravity 始终使用 `default`。两者都保留 `--sandbox` 和一次性人工确认。微信的 `antigravity-review.json` 和 `codex-review.json` 分别存储各引擎的用户选择。审批设置文件损坏、不可读或绑定不符时，使用人工审批。

在 macOS 图形登录环境运行 `bash mac/test.sh`。测试覆盖模拟飞书与微信事件、子进程、文字和卡片审批、重复消息、凭据过期、工作区互斥、状态报告、剪贴板和界面尺寸。单独验证 Node 层可运行 `node --test feishu-codex/*.test.mjs`。

真实授权和收发要单独验证。请本人在每个已连接的渠道中发送 `/状态`、一条只读任务和 `/测试审批`。飞书分别检查批准、拒绝后卡片的状态。微信分别引用当前审批消息回复「批准」和「拒绝」。核对不了引用时，请直接发送原审批消息中的「批准 口令」或「拒绝 口令」。旧引用、无引用的单独「批准」和重复回复都不能放行操作。模拟审批不会执行操作。升级任何 CLI 后，在隔离测试项目中复核真实任务中断、审批拒绝和历史接续。

在隔离测试环境检查新版界面和工作区切换。

1. 核对首页和菜单栏的渠道状态。暂停一个没有其他账号在运行的渠道，确认首页隐藏该卡片，再从「添加渠道」恢复。连接故障时应能通过卡片进入「连接设置」。
2. 在一个在线且空闲的渠道打开「工作区」，添加测试目录并点「切换到此项目」。在两边分别发 `/状态`，确认只有目标渠道的当前目录变化。用 `/切换 1` 返回默认目录，再核对两边的「最近活动」。
3. 移除测试目录，确认两个渠道的清单都已更新，磁盘文件仍在。检查「全局设置」中的登录启动、更新和程序路径。
4. 分别通过成员行和「工作区」页的项目菜单修改工作区名称。核对成员专属名称独立，共享项目名称同步至飞书、微信主账号和有权访问该项目的成员。改名应保留目录路径和对话历史。
5. 用独立测试账号检查成员的专属工作区、会话列表和审批。核对受保护任务能在目录内写入测试文件，访问目录外文件和联网应失败。用无敏感文件的测试清单验证两级开关、权限收回、对话重开和移除后文件保留。本人扫码与手机收发需单独验证。

## AI 配置入口

完整规则随包放在 `Contents/Resources/AI-SETUP.md`。主程序支持下列命令，可附带 `--engine codex` 或 `--engine antigravity`。

| 用途 | 飞书 | 个人微信 |
| --- | --- | --- |
| 输出配置指令 | `--setup-prompt` | `--wechat-prompt` |
| 查询本机依赖、绑定和心跳 | `--setup-status` | `--wechat-status` |
| 请求打开交互引导 | `--setup` | `--wechat-setup` |

微信命令只针对主账号，成员由应用内单独管理。查询已有绑定时以保存的智能体为准。交互引导只支持标准安装目录，按渠道依次运行。授权和新绑定均由本人确认。

## 兼容性

旧版配置缺少 `bindings` 时，飞书继续使用 Codex。新配置以 `bindings.feishu` 保存 `codex` 或 `antigravity`，`agy` 为可选绝对路径。旧 `threads` 仅用于飞书的 Codex 会话，其他组合使用分开的 `channelThreads`。微信单独保存智能体和程序路径。

继续使用原 Bundle ID `local.feishu.codex.mac`、登录项标识、数据目录和 GitHub 更新源。手动升级先退出旧应用。交互引导兼容 `/Applications` 或 `~/Applications` 中的 `AgentLink.app`，也兼容原位升级后仍名为 `FeishuCodex.app` 的目录。内部可执行文件为 `Contents/MacOS/AgentLink`。

## 应用内更新

应用从 [GitHub 最新正式版](https://github.com/xuhaoyuan/FeishuCodex/releases/latest/download/appcast.xml) 获取更新清单。默认每天检查一次，也可在「全局设置」中关闭自动检查或点「检查更新」。下载和安装由用户确认。版本比较使用递增的 `CFBundleVersion`。

构建脚本从 Sparkle 官方 Release 下载 2.11.0，校验 SHA-256 与代码签名，保留框架签名并附带许可证。可用 `SPARKLE_CACHE_DIR` 指定下载缓存目录。首次构建需联网。普通构建和测试无需发布私钥。

### 维护者发布正式版

1. 更新 `mac/Info.plist` 的 `CFBundleShortVersionString` 和 `CFBundleVersion`，保持现有更新源、公钥、应用标识。版本号使用三段式，构建号严格递增。
2. 运行 `bash mac/test.sh`，确认测试通过，再提交并推送源码。使用存有原有密钥的发布 Mac 运行 `bash mac/release.sh`。脚本读取钥匙串中的专用 EdDSA 密钥，检查公钥一致，重新构建应用，对 DMG 与更新清单签名并验证，最后打印产物目录。
3. 用与版本一致的标签（例如 `v1.11.0`）新建 GitHub Release 草稿，上传同一次生成的 DMG、`appcast.xml` 和 `SHA256SUMS`。核对资产后发布为最新正式版。发布后检查签名与下载地址，用旧版本实测升级。只发布标签或缺少清单时，客户端无法更新。

不要在提交、构建日志或发布文件中包含私钥。独立分发的派生版本需要使用自己的密钥、更新源及应用标识。Sparkle 签名用于校验更新清单与安装包，Apple Developer ID 签名与公证需要另外办理。
