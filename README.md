# tenon-daemon

每台主机一个常驻服务，负责会话、原生运行、轮次、人工审批、本机与跨机委派、手动交接和事件同步。本机 CLI、MCP 和桌面端在 macOS 和 Linux 共用 Unix socket，Windows 使用按数据目录区分的命名管道。管道只授权当前用户并拒绝网络登录。桌面端和 CLI 在握手前通过 Windows API 核对该连接服务端的账户。Windows 版使用系统自带的 Windows PowerShell 设置访问控制，支持通过桌面程序启动后台服务，暂不注册系统服务。局域网加密连接和 relay 默认关闭，委派工具按会话授权注入。生产入口为每个内置 harness 登记一个 Runtime，测试通过参数传入 `FakeRuntime`，它不会编进 `dist`。Tenon 为委派工具、历史回读、插件工具和远端 Run 传入会话级 MCP，不改写 harness 或项目配置。

Windows 的后台服务和桌面端共用 CLI 查找规则，按用户 PATH、官方安装目录、npm 全局前缀和 WinGet 链接查找原生程序。WSL2 使用发行版已有的 Linux x64 版 Node.js 24 运行后台服务，数据位于 `~/.tenon-wsl`，跳过 Windows 挂载目录下的 CLI。同一 Windows 用户主动选择发行版后，桌面经 `wsl.exe` 的标准输入输出连接其私有 Unix socket，无需启用局域网或中继。

## 开发与验证

使用 Node 24、pnpm 和 macOS。在 Mac mini 上编辑代码、构建项目，运行单仓测试、单机 E2E 和真实模型用例。双机委派验收使用 Mac mini 和 jasontan。在验证机上并排检出同一功能分支的 daemon、protocol、plugins/memory 和 plugins/super-agent，先构建 protocol。业务协议仅协商 v4，事件沿用 v2 条目模型。局域网配对测试需要机器上至少有一个非回环 IPv4 地址。

```sh
cd protocol
pnpm install && pnpm gen:check && pnpm test && pnpm build
cd ..
(cd plugins/memory && pnpm install)
(cd plugins/super-agent && pnpm install)
cd daemon
pnpm install
pnpm lint
pnpm typecheck
pnpm build:bundled
pnpm test
```

`pnpm build` 会同时构建已检出的内置插件。单仓开发未检出插件时仍可编译 daemon。`pnpm build:bundled` 要求全部内置插件都已检出，发行目录在 `dist/builtins/`。名单只写在 `build-plugins.mjs`，daemon 加载发行目录里的全部插件。构建后运行测试会包含内置插件集成用例。

本仓库使用 `"@tenonade/protocol": "link:../protocol/ts"`。已在 MacBook 用 Node 24、pnpm 12 实测模块导入和 TypeScript 类型解析。协议包的 exports 指向构建产物，改过协议后也要在 protocol 根目录重新构建。线上类型和解码都由这个包提供。版本协商、结果配对和兼容规则见同级 protocol 的 `docs/compatibility.md`。

| 路径 | 内容 |
| --- | --- |
| `src/storage/` | SQLite 迁移、事件、实体投影、待回复记录和幂等回执 |
| `src/runtime/driver.ts` | 适配器接口和流式事件类型 |
| `src/runtime/remote.ts`、`src/core/hosted-runs.ts`、`src/core/hosted-turn.ts` | A 端远端驱动、B 端 Run 宿主和原生事件转发 |
| `src/peers/runtimes.ts` | 其他电脑上的 Runtime 目录和远程执行目标核对 |
| `src/runtime/registry.ts` | 设备、harness、账号注册与能力检查 |
| `src/runtime/claude/` | Claude Agent SDK 会话、事件映射和人工交互 |
| `src/runtime/codex/` | 每个会话独立的 Codex app-server、stdio RPC 和 thread 事件映射 |
| `src/runtime/stdio.ts` | Codex、ACP 和 Pi 共用的 LF 分帧、请求关联与进程关闭 |
| `src/runtime/acp/` | 通用 ACP v1 客户端、Antigravity、Grok 和 Cursor 的原生会话配置 |
| `src/runtime/pi/` | Pi RPC 会话、消息与工具映射、引导和压缩；`remote-extension.ts` 由 Pi 加载，把文件和命令工具转到项目所在的电脑 |
| `src/core/` | Session、Run、Turn 生命周期和人工回复 |
| `src/core/delegation.ts`、`src/storage/collaboration.ts` | 委派链接、状态、回执、按版本排队的通知和幂等键 |
| `src/core/change-run.ts`、`src/core/history.ts` | 切换运行、预算回放与历史分页 |
| `src/mcp/`、`src/api/mcp-access.ts` | stdio 工具、注入量估算和按会话授权 |
| `src/core/topics.ts`、`questions.ts` | 总管的话题、提问卡、交回和记录文件 |
| `src/core/remote-projects.ts` | 其他电脑上的项目：汇总可选项、核对总管的绑定 |
| `src/plugins/` | 本地目录预览和安装、插件进程、双向 JSON-RPC、动作与视图 |
| `src/api/` | Unix socket、局域网、relay 和 WebRTC 直连的加密通道、配对、连接路由、订阅和协议客户端 |
| `src/cli.ts`、`src/cli/` | Commander 入口、进程管理和业务命令 |
| `test/contract/` | 各驱动共用的 Vitest 契约和 FakeRuntime 的接入示例 |
| `test/e2e.test.ts` | 临时数据目录、真实 socket、CLI、断线补推和重启测试 |

## 运行与配置

`TENON_HOME` 默认为 `~/.tenon`。用 `tenon project add <path>` 登记已有目录，`tenon project list` 列出项目。普通项目保存在 Tenon 的 `config.json`，可离线添加和列出。daemon 运行时经它登记并通知已打开的客户端。daemon 运行时列表另含数据库登记的临时工作区。相对路径会转为绝对路径，重复登记返回原项目。每次 `ListProjects`、新建或续接会话都会重新读取配置。

本机和已配对用户协商 `displaySettings` 后，用 `UpdateDevice` 和 `UpdateProject` 修改名称和图标。委派连接与 MCP 不开放。设置写入所属电脑的 `config.json`，电脑用 `device`，项目用对应的 `projects` 条目。省略字段保留原值，`null` 恢复默认电脑名称、目录名或默认图标，同一字段后保存的生效。macOS 默认使用系统设置中的电脑名称，取不到时和其他系统一样使用主机名。路径和 ID 保持不变。重连从 `Welcome.device` 取得最新电脑信息，在线时其他已协商的用户收到 `DeviceUpdated`。项目订阅者收到 `ListChanged` 后重读项目列表。委派目录在登记或连接时同步名称，经 `PeerUpdated` 通知订阅者。mDNS 的名称最多广播 250 个 UTF-8 字节，配对握手提供全名。

手动项目头像用 `UpdateProject` 设置，另须协商 `projectAvatars`，CLI 不提供。`avatar` 是最多两个字，或与[总管头像](#super-agent-设置)要求相同的图片。协商 `projectSetup` 后，`avatarShape` 是图标和文字共用的背景形状，`letterColor` 是首字母和文字共用的渐变，`imageBackground` 是当前上传图片的衬底。三项写入 `config.json` 的项目条目，旧 `color` 独立保留。重新裁剪已保存的图片或单独改衬底时，按 `expectedAvatarId` 核对原图，避免覆盖其他设备刚换的图片。`avatar` 与 `icon` 只留后设置的一个。图片存在数据库的 `project_avatars` 表，每个项目只留当前一张，条目里只带内容标识，用 `ReadProjectAvatar` 读取。移除项目时删掉图片。规则见[协议说明](../protocol/docs/v4.md#项目头像)。

daemon 运行时用 `tenon project remove <projectId>` 移除项目。这只取消登记，不动目录里的文件。会话数据保留，但不再列出。重新添加同一目录时恢复原项目 ID、名称、图标、文字头像、背景形状、背景色和会话，图片头像要重新上传。项目里有任务在进行或等用户时报 `SessionBusy`，带 `sessionId`。总管的负责范围会去掉这个项目，重新添加后不自动恢复。

首次启动 daemon 或首次离线读取、登记项目时，在 `$TENON_HOME/device-id` 保存随机设备 ID。不同数据目录独立生成，主机名只作显示。换网络或重启后，Runtime、会话和项目仍使用同一设备 ID。跨机授权校验固定公钥，设备 ID 不授予权限。

本机用户和已配对用户客户端可用 `ListDirectory { path? }` 在目标机浏览目录，再用 `AddProject` 登记。路径须为绝对路径，浏览时省略路径从目标机用户主目录开始。结果含当前目录、上级目录（根目录省略）和直接子目录。跳过隐藏项、无权访问的子目录和失效链接。目录链接按真实路径打开和去重，`isGitRepository` 只标记仓库或工作树根。浏览要求 `projectDirectories`，远端登记同时要求该能力和 `sessionManagement`。peer 和 MCP 均无权浏览、添加或移除项目。

- 直连或完整中继的已配对用户及本机用户在协商 `projectSetup` 后可用 `CreateDirectory` 新建单层目录、`PreviewProject` 获取未保存的项目和头像候选。新建文件夹立即生效。同一个请求按回执重放，另一次创建同名目录不覆盖，`AddProject.settings` 与首次登记一起写入。已登记的路径沿用原设置。
- `src/core/project-icons.ts` 只读静态清单和常用图标入口，查项目本身及有标记的直接子目录、`apps/*`、`packages/*`。最多检查 32 个子目录，跳过依赖和软链。不执行项目脚本，不从网络取图。PNG、JPEG、WebP、ICO、带 PNG 的 ICNS 和 SVG 在工作线程中转成小 PNG，每张不超过 64 KB，最多返回六张图片和共 16 个候选。
- 未手动设置时默认跟随产品图标、技术栈和首字母。配置只保存用户固定的 `avatarSource`（相对来源、技术栈或 `initials`），识别结果存在内存。读列表后异步识别，有客户端订阅时每分钟复查一次，结果变化沿用 `ListChanged` 和 `ReadProjectAvatar`。手动设置优先，旧表情继续保留。
- 识别产品图标时跳过全透明图片，只裁掉外围全透明像素，再等比缩小、居中补成方图。保留半透明边缘，不改源文件、用户上传的头像或对话图片。
- 同一仓库内分别添加的不同目录独立分组。不同工作树中相对路径相同的项目归为一个，导入对话只查对应目录。

协商 `sessionImport` 后，用户客户端可用 `ListImportableSessions { projectId }` 列出项目目录和同仓其他工作树内相同相对目录的对话。路径按真实目录精确匹配，无项目不支持。用 `ImportSession { projectId, runtimeId, nativeSessionId }` 导入，工作树自动登记为项目。导入前应在终端退出该对话，daemon 不检查占用。

驱动实现 `listExternalSessions(cwd, signal)` 和 `readExternalSession(cwd, nativeSessionId, signal)` 后参与导入。Claude 用 SDK 列举并排除程序调用，从 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）下的 `projects/*/<sessionId>.jsonl` 按行读取主对话，按 UUID 去重，保留压缩前后的历史和压缩标记。Codex 通过独立的 app-server 按工作目录分页列出各提供方的主对话，排除空对话和临时调用，用 `thread/turns/list` 的完整视图按时间顺序读取，轮中插话按用户消息分开。历史按原时间一次落库，子代理只留调用和结果。客户端按 `Session.importedRunId` 跳过历史通知和未读。归档后再次导入恢复原会话。下一条消息通过 `resumeSession` 接续原生 ID。

Pi 只读项目的 JSONL。优先用 `PI_CODING_AGENT_SESSION_DIR`，其次用项目和全局设置的 `sessionDir`，默认在 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）下的 `sessions/<目录编码>/` 查找。用文件头的 `cwd` 核对项目，沿最后一条记录的 `parentId` 链恢复当前分支，保留压缩前的原文和压缩摘要。续聊用文件头的 `id` 调用 `pi --session`。

agy、Grok 和 Cursor 通过 ACP 的 `session/list` 按工作目录分页列出对话，按用户消息分轮，排除空会话。Grok 只需支持列表，首条输入和历史都从 `updates.jsonl` 顺序读取，使用 `params._meta.agentTimestampMs` 的毫秒时间。缺少记录的会话跳过，导入期间不调用 `session/load`。Cursor 用 `session/load` 回放首条输入和完整历史，旧版没有回放内容的会话不列出。agy 还需支持加载，优先从原生记录读取首条输入，缺少记录时串行加载。历史用独立进程执行 `session/load`，不挂载 MCP、不发消息、不更改设置，拒绝反向请求。agy 不提供 IDE 对话和逐条时间，轮次与条目统一取列表的 `updatedAt`。

`SearchFiles { projectId?, sessionId?, query, limit }` 按文件名和相对路径查找，要求 `fileSearch`，请求可用 `Cancel` 中止。传 `sessionId` 时查该会话的实际工作目录，跨机受托会话就是它自己的 worktree。没有会话时传 `projectId`，查登记的目录。文件清单由 `git ls-files` 实时给出，遵守 `.gitignore`。非 Git 目录借用 `$TENON_HOME/run/empty.git` 这个空仓库，用同样的规则。真实路径在项目外的链接不返回。读取最多 5 秒，超大目录到时间就用已读到的部分。

`SearchMessages { query, limit, sessionId? }` 需要 `messageSearch`，可用 `Cancel` 中止。只查本机已登记项目的用户发言和 Agent 回复，包括归档、话题和委派的子对话。提问卡只搜已选标签和自填答案，命中定位到卡片，附言定位到用户消息。不搜密文问题、题面、未选选项、分叉前缀、上下文回放、工具、思考、自动通知、注入内容和附件。关键词最多 256 个码点，去掉首尾空白后按字面匹配，英文不分大小写，空串返回空结果。

`MessageMatches { matches, hasMore, moreSessionIds? }` 按消息先后从新到旧，每条消息只取首次命中，旧消息没有记录时间时省略 `startedAt`，`snippet.slice(matchStart, matchEnd)` 为命中文字。总上限 `limit` 为 1 到 100，CLI 默认 20。全局搜索时每个对话最多 3 条，且不超过总上限的一半（向上取整）。任一限制省略了命中就返回 `hasMore: true`。归档对话附项目 ID 和已有的标题。

全局搜索用 `moreSessionIds` 列出本次已显示且还有更多命中的对话，没有时省略。传入 `sessionId` 只查该对话，最多返回最新的 `limit` 条，超出时只带 `hasMore: true`。

`Project.repository` 给出仓库 ID、工作树根、分支和是否附加工作树。ID 取本机 Git 公共目录的真实路径，主工作树和同仓附加工作树共用。仓库根项目另带可选的 `repositoryKey`，取 `projectRepositoryKey` 规范化后的远端标识，用于跨电脑识别同一仓库。会话的 `workspace` 按实际工作目录计算，游离 HEAD 省略分支。例如跨机受托会话在独立工作树中运行，不能沿用原项目的分支。列表按目录合并读取，轮次结束时检查分支变化。只读本机 Git 元数据，不联网、不轮询。

普通新对话可用 `tenon session create --runtime <id> --project <id> --worktree [--base-branch main] [--branch feat/login]`。需选择已登记的 Git 仓库根目录。协商 `sessionWorktree` 后，`ListWorktreeBranches` 只读本地分支，`CreateSession.worktree` 才建目录。省略起始分支从当前提交开始，省略新分支名时保留游离 HEAD。不会切换原目录、覆盖分支或复制未提交内容。多仓项目只有根仓应用分支选项。续聊与面板跟随新工作区，归档沿用委派工作区的清理规则，保留命名分支。 其他未归档对话即使单独登记了该目录或它的子目录，也会按正在共用工作区处理。

省略配置时项目列表为空。手写配置时使用绝对路径，简写成字符串时路径本身就是项目 ID。

```json
{
  "delegation": { "tools": true },
  "projects": [
    { "id": "demo", "name": "Demo", "path": "/Users/me/Developer/demo" },
    "/Users/me/Developer/another"
  ]
}
```

入口是 `node dist/cli.js`，包的 bin 名为 `tenon`。以下命令从 daemon 仓库执行。

```sh
node dist/cli.js project add /Users/me/Developer/demo
node dist/cli.js project list
node dist/cli.js project search "$PROJECT_ID" client
node dist/cli.js session files "$SESSION_ID" client
node dist/cli.js session search "Tenon" --limit 20
node dist/cli.js session search "Tenon" --session "$SESSION_ID" --limit 100
node dist/cli.js project remove "$PROJECT_ID"
node dist/cli.js daemon start
# 后台运行时改用下面的启动命令，等 socket 就绪才返回
node dist/cli.js daemon start --detach
node dist/cli.js daemon status
node dist/cli.js runtime list
node dist/cli.js runtime refresh "$RUNTIME_ID"
node dist/cli.js session list
node dist/cli.js session create --project /Users/me/Developer/demo --runtime "$RUNTIME_ID"
node dist/cli.js send "$SESSION_ID" "hello"
node dist/cli.js commands --project "$PROJECT_ID" --runtime "$RUNTIME_ID"
node dist/cli.js watch "$SESSION_ID" --cursor 0
node dist/cli.js approve "$APPROVAL_ID" allowOnce
node dist/cli.js answer "$QUESTION_ID" --select 1 --select 2 --text "补充说明"
node dist/cli.js answer "$SECRET_QUESTION_ID" --stdin
node dist/cli.js daemon stop
```

### daemon 日志

前台、App 后台启动、launchd 和 systemd 都由 daemon 写入 `$TENON_HOME/logs/`。目录权限 0700，文件 0600。每行一条 JSON，启动失败时可查 `Daemon startup failed` 的阶段和错误码。

- `daily-*.jsonl` 默认记录版本、启停、连接和配对、命令类型、请求 ID、耗时、错误码、会话状态变化、插件启停和进程异常。保留 7 天，合计最多 20 MB。
- `test-*.jsonl` 是否记录由 daemon 自己的版本决定，见下表。记录时额外包含状态前后差异、协议收发摘要和各 harness 在过滤前的帧结构。Claude 的 `Harness frame` 和 `Converted events` 可按进程与 `frameId` 对照，空事件列表表示该帧未生成条目。保留 3 天，合计最多 50 MB。
- 两类都省略密钥、令牌、环境变量值和配对邀请。路径用代号，正文、命令、输出和异常消息只记类型和长度。堆栈最多保留 10 个调用帧，只记函数名、文件名和行列号。过大的帧限制深度和字段数。原文请查本机任务记录。
- 未捕获异常或未处理的 Promise 拒绝导致进程退出时，daemon 会在退出前同步写一条脱敏的日常日志，仍受停写条件和容量上限约束。查找 `Daemon crashed` 和 `origin` 可区分两种来源。
- 单文件达到 2 MB 前轮转，启动、轮转和每小时清理。异步队列拥塞时先丢测试记录，日常日志记录丢弃数量。剩余空间低于 1 GB 暂停测试记录，低于 256 MB 或写入失败暂停全部记录，每分钟检查恢复。

| 版本 | 测试日志 |
| --- | --- |
| 内测版（`-alpha.`） | 默认打开，不自动关闭。关掉后重启和更新都保持关闭 |
| 测试版（`-beta.`）和未打包的源码运行 | 默认关闭，每次打开有效 2 小时，重启沿用原到期时间 |
| 正式版 | 不记录，`SetTestLogging` 也不能打开，以前留下的文件照常清理 |

打包脚本会在版本号后加 `+<摘要>`，没有摘要的就是源码运行。开关存在 `$TENON_HOME/test-logging-until`，`0` 表示用户关掉了。

本机用户和已配对用户协商 `logManagement` 后可调用 `GetLogStatus`、`SetTestLogging { enabled }` 和 `ClearLogs`。委派连接和 MCP 不开放。清理只删这两类日志，保留开关和任务记录。三条命令均返回 `LogStatus`，包含 `testEnabled`、开启时的 `testExpiresAt`（Unix 毫秒，内测版不会到期，固定返回两小时后）、合计 `sizeBytes` 和全部停写标记 `writeStopped`。

本机和已配对用户可独立协商 `logExport`，普通中继也可用，委派连接和 MCP 不开放。`ReadLogs` 按时间合并最近 24 小时的日常和测试日志，以 `LogData` 单帧返回。`data` 是 JSONL 经 gzip 压缩后再用标准 base64 编码的内容。压缩后超过 512 KiB 时丢弃较早的整行，`truncated` 为 `true`。daemon 不上传日志。

### 本地插件

只安装信任的本地目录。插件以当前用户身份运行，没有系统级隔离。预览只读清单和目录，显示全部贡献、SHA-256 摘要和绑定时的估算注入量。安装再次预览，确认后复核摘要。脚本可用 `--yes` 跳过确认。

```sh
tenon plugin inspect test/fixtures/plugins/probe
tenon plugin install test/fixtures/plugins/probe
tenon plugin list
tenon plugin enable probe
tenon plugin run probe echo --values '{"text":"你好"}'
tenon plugin view probe recent
tenon plugin disable probe
tenon plugin remove probe
```

默认复制到 `$TENON_HOME/plugins/<id>/`，`--link` 链接源目录，修改代码在下次启动时生效。目录内的符号链接须为指向目录内的相对链接。清单变更需要移除后重装。移除会保留源目录和 `$TENON_HOME/plugin-data/<id>/` 中的运行数据。安装后插件默认关闭。启用后 daemon 重启会恢复进程。崩溃只按清单的 `restart` 声明重启，状态为 `failed` 时重新执行 `enable` 可重试。

客户端需协商 `plugins`。预览、安装、移除，以及启停非内置插件，仅限本机用户。已配对的远端用户也能查看插件列表和视图、打开面板、执行动作。再协商 `builtinPlugins` 后，可启停内置插件。`ListPlugins` 和 `GetPluginView` 传 `subscribe: true` 订阅，分别接收 `PluginUpdated` 和 `PluginViewChanged`，传 `false` 取消。动作按字段 ID 提交全部值，无字段时可省略 `--values`。`plugin view` 和 `plugin run` 用 `--session` 或 `--project` 指定任务或项目，对列表里的一项执行动作时加 `--view` 和 `--item`。

插件提供面板的写法见[写一个面板插件](../protocol/docs/plugin-panels.md)，`test/fixtures/plugins/panels` 是测试用的样例。声明 `activation: "onDemand"` 的插件在打开面板、读取视图或执行动作时启动，全部结束 30 秒后停止。

`CreateSession.plugins` 可传 `[{"pluginId":"probe"}]`。轮次之间用 `SetSessionPlugins` 整体替换，空数组解绑。工具改变时按需换 Run 续接。插件停用后保留绑定，停止注入。插件工具独立于委派开关，经 `tenon` 门面调用，daemon 复核当前 Run、绑定和输入。说明的送达方式见[会话说明](#会话说明)。`GetSessionInjections` 按 `plugin:<id>` 分列工具和说明，估算与预览一致。probe 工具 49 tokens，说明 7，未绑定时增加 0。

- 插件通过 `session.bound` 收到会话 ID 和项目根。协调插件启动或重新绑定时，先收到主对话，再收到它的每个话题（含已归档话题）。新开话题时也通知一次。给协调插件的话题通知带 `topicOf`，值为主对话 ID，话题本身不绑定协调插件。
- 插件通过 `host.request` 读取绑定会话、正在为其显示面板或视图的会话及它们的本机委派树。主对话绑定的协调插件还可只读所属话题和话题派出的任务，解绑即失去这项权限。用话题或其任务的 ID 调用 `GetDelegationTree` 返回以话题为根的树。`Subscribe` 每次从游标取下一帧。
- `turn.starting` 和 `turn.ending` 期间时间线用 pluginActivity 显示插件名、阶段和最新进度，钩子执行时轮次保持运行，可取消，不能引导。钩子不限时，失败记为 `plugin`。
- 声明 `usageHistory` 才能用 `host.request` 查询[用量记录](#用量记录)，范围是本机全部会话，不含对话内容。
- 插件进程只继承 `PATH`、`HOME` 等基本环境变量，以及 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`ANTIGRAVITY_HOME`、`GROK_HOME` 这几个数据目录，还有 `SSH_AUTH_SOCK` 和代理变量，不含其他密钥。
- 声明 `sessionMessages` 才能用 `host.sendMessage` 唤醒直接绑定的会话。空闲时新轮带插件来源，忙时优先引导，不能引导时在内存排队至本轮结束。

### 内置插件

内置插件不能移除。内置 Super Agent（Domo）始终开启，启动时忽略以前保存的关闭状态，本机和远端都不能关闭。启动失败可用 `tenon plugin enable super-agent` 重试。普通对话不增加注入。记忆和工作台默认关闭，“请求”和“用量”默认启用且不注入内容，打开时才启动。本机和已配对的远端用户都能启停这些可选插件。已有独立安装的同名插件继续使用原安装。

```sh
tenon plugin enable memory
tenon plugin enable workbench
tenon session create --runtime "$RUNTIME_ID" --title "发布检查" \
  --managed-project "$APP" --managed-project "$API"
tenon session plugins "$SESSION_ID" --managed-project "$API" --managed-project "$DOCS"
tenon project list --remote
tenon session plugins "$SESSION_ID" --managed-project "$API" --remote-project "$B_PEER:$B_PROJECT"
tenon session plugins "$SESSION_ID" --clear
```

- 每次创建都得到独立的 Super Agent，有自己的工作目录 `$TENON_HOME/agents/<会话 ID>`，权限 0700，不属于任何项目，不能传 `--project`。用可重复的 `--managed-project` 选负责的已登记项目，传入此选项会绑定 Super Agent。只有创建时绑定的会话才是 Super Agent，已有的普通会话不能改成。`--remote-project <peerId:projectId>` 添加只在已连接电脑上的项目，也可重复，规则见[其他电脑的项目和会话](#其他电脑的项目和会话)。其他会话插件用可重复的 `--plugin` 选择。`session plugins` 整体替换绑定，单独传 `--managed-project` 或 `--remote-project` 时只替换对应一类项目，保留另一类项目和其他插件绑定，`--clear` 清除显式绑定。
- 内置会话工具插件（记忆、工作台）统一采用单一全局开关：启用即同步开启 `autoBind` 对本机全部对话与 Super Agent 生效，停用即全部关闭（不再保留项目设置或 Super Agent 单独例外）。普通会话默认读写项目记忆，Super Agent 默认读写自己的私有记忆，指定 `projectId` 可访问负责的项目，存储位置为 `$TENON_HOME/plugin-data/memory/`。不会在开场或后续提示中自动注入记忆或工作台正文。
- 工作台（`workbench`）统一管理待办和产物。每台电脑独立保存，关闭后保留数据，拒绝访问本机工作台。用户客户端协商 `unifiedWorkbench` 后可以管理工作台，读取产物快照还需 `artifactFiles`。基础中继和 MCP 不提供这些协议命令。会话里的 Agent 通过以下六个免审批工具操作。
  - `publish_artifact` 用 `path` 发布会话目录或授权项目内的文件和目录，目录默认入口为 `index.html`。按入口识别种类，根目录的 `canvas.json` 为只读画布（[清单格式和排版规则](../protocol/docs/v4.md#画布清单)，发布和导入时在快照中校验，不改写清单），Markdown 为单文件笔记（统一成 `note.md`），HTML 为页面。也可用 `markdown` 直接写笔记，或只传 `url` 按 `FetchNote` 的默认规则抓取。两者同传只记录来源。省略 `projectId` 新建全局产物，填 `current` 选当前项目。传 `artifactId` 发布新版本，原件保留项目、来源对话和未修改的来源网址。对话卡片指向发布时的版本。文件按内容 hash 去重，保存在 `$TENON_HOME/artifacts/`。
  - `list_artifacts` 可按项目、关键词和种类查找，`read_artifact` 默认列出最新版本的文件。传 `path` 读取文件，笔记用 `note.md`，每次最多读 16000 个码点，有 `nextOffset` 就传入 `offset` 续读。
  - `create_todos` 按用户要求一次记 1 到 50 条，`projectId` 可填 `current` 或本机项目 ID，省略为全局。`list_todos` 默认列未完成事项，传 `todoId` 读详情。`update_todo` 修改字段和状态，实际做完才勾选。新建和修改时用 `artifactId` 关联本机产物。
  - 客户端用 `ListTodos` 和 `ListArtifacts` 分页读取，每页最多 200 条且不超过 1 MiB。有 `nextCursor` 时带原筛选条件和 `cursor` 续读。`CreateTodo` 按 ID 去重，`UpdateTodo` 返回 `previousStatus`，用 `null` 清空可选字段。变更推送 `TodoUpdated`。移除项目保留待办和原项目 ID。待办与 Domo 任务账本互不影响。
  - `FetchNote` 只返回标题、Markdown 和提取方式。本机抓取逐跳拒绝 localhost、以 .localhost 或 .local 结尾的主机名和内网、回环、链路本地等保留 IP 字面量（含 IPv4 映射的 IPv6）。允许非标准端口，域名交给代理或系统解析，不预查 DNS 或固定 IP，因此不拦截域名解析到的内网地址。最多跳转 5 次，禁止 HTTPS 降级，不执行脚本或携带 Cookie。网页限制 8 MiB，下载限时 15 秒，独立线程解析限时 10 秒。X、Twitter 默认用 Firecrawl，其他网址仅在显式选择时交给它。需自行安装并登录 `firecrawl`，daemon 检查登录状态，不读取密钥。Firecrawl CLI 1.32.0 会在最近抓取记录中保留网址和抓取 ID。本机抓取失败不会自动切换服务。
  - `SaveNote` 用客户端提供的 `artifactId` 去重，`UpdateArtifact` 修改标题和项目，传 `projectId: null` 改为全局。仅笔记可传 `markdown` 更新正文，必须带读取时的 `expectedVersion`（正整数），成功后生成新版本。仅改标题或项目可省略版本号，不生成新版本。传入版本与 `latestVersion` 不一致时返回 `ArtifactChanged`，不写文件、不修改产物。客户端保留本地编辑并重新读取最新版。同一请求重发命中回执时返回原结果。两条命令都返回 `ArtifactPublished`。正文最多 131072 个码点，自动提取最多 300 字摘要，图片只保留绝对网址。旧库保留待办和已发布页面，去掉旧笔记表和笔记关联，不访问旧的 `$TENON_HOME/notes/` 目录。
  - [导入产物](../protocol/docs/v4.md#导入与导出)仅限本机和有控制权的 App。桌面验证并解开 `.tenon` 后，在同一连接用 `UploadArtifactFile` 分段上传，再发 `ImportArtifact`。后台校验路径、分片、文件数量、大小和入口，保留原字节。断线清理暂存。提交结果未知时先沿用原 `artifactId`、`uploadId` 和参数重试，成功过就返回已有产物，其他已有 ID 报 `ArtifactExists`。导入只建首版，电脑间的上传仍只允许为已有产物发新版本。
  - 转换新建一份，保留原件。待办直接存笔记时用 `SaveNote` 创建，`UpdateTodo` 关联新 ID，重试沿用原 ID。待办做成页面用普通引用，不传 `start`，不改状态。
  - `GetArtifact` 返回摘要和版本，指定 `version` 还会列出文件。`ReadArtifactFile` 用 `source: "artifact"`、`artifactId`、`artifactVersion` 和 `path` 分段读取。摘要和详情均带 `sessions`，没有关联时为 `[]`。变更推送 `ArtifactUpdated`，改标题或删除时还推送关联的 `TodoUpdated`。
  - 引用使用 `pluginId: "workbench"`，`kind` 为 `todo` 或 `artifact`。引用产物记录关联对话，不改项目。给一条待办带 `start: true` 可发空正文，开始时记对话、改为正在做，本机全局待办随本次所选项目归属。
  - [跨电脑命令](../protocol/docs/v4.md#跨电脑使用工作台)每段连接须同时协商 `unifiedWorkbench` 和 `resourceAccess`。已认证的 daemon 优先走出站连接，只有入站时用 `PeerCall` 和 `PeerReply`。只读会话回看正向仅需 `remoteProjects`，反向仅需 `resourceAccess`。旧客户端回放和推送省略不支持的引用、异机卡片和异机关联。
  - 异机引用带 `source`，只需存放内容的电脑开启工作台。普通提及待办不预查，开始待办用 `StartTodo`，引用产物用 `UseArtifact`，均保留原项目，失败就拒收消息。除新建待办外，其余工具可传 `computer`，异机仅能给已有产物发布新版本，不能删除。搬待办用 `GetTodo`、`ImportTodo`，确认目标副本后再删除原件。关联产物留在原电脑时带上 `artifact.deviceId`。
- 原生子 Agent 卡片按子会话的工具条目计数，流式更新不重复计入。Codex 记录任务名称和原生用时。旧卡回放仅在父子关系匹配时补统计，名称从已登记的本机原生线程读取，用时只在原生末段终稿与卡片一致时补齐，不修改历史。
- 已协商 `sessionImages` 的本机或配对用户客户端可以读取对话图片，MCP 和其他 daemon 不能使用。只允许会话实际工作目录内的图片或本会话已成功读图的记录。回复预览带 `replyId` 时，只查本会话中回复前的单路径读图。优先用同轮最近一次成功的记录。目录外的绝对路径只作查找键，本轮没有成功记录时允许跨轮复用，最近一次读取失败时不跨轮查找更早的同名图片。可预览工具唯一的内嵌图，读取目录外的文件只认本机 Codex imageView 完成时绑定的文件版本，拒绝链接或其他替换。临时文件已清理或覆盖、工作区已归档或旧记录没有文件版本时，按需核对 Codex 线程、工具编号、路径与原始返回记录。原生图片以内容摘要作为传输版本，来源切换时仍须逐字节一致。工具内嵌图留在源端，超过单帧容量的图保存在私有附件区，事件和快照只给引用。先在工作线程生成最长边 340 像素的缩略图，再按版本分段读取原图。支持 PNG、JPEG、WebP 和 GIF，单图最多 20 MiB、3200 万像素。见[对话图片](../protocol/docs/events.md#对话图片)。
- 图片和文件用 `--attach` 附加，可重复，例如 `tenon send "$SESSION_ID" "看这张截图" --attach shot.png`。附件保存在 `$TENON_HOME/data/attachments/`，已发送的一直保留。规则见 [protocol 附件](../protocol/docs/events.md#附件)。
- 同一主机上的已有会话可按 ID 引用，例如 `tenon send "$SESSION_ID" "帮我回复，按第二个方案继续" --reference "$OLD_ID"`。可重复传 `--reference`。模型按需回读，读取授权随该轮结束失效。协作开启时还可以用 `send_message` 给它发消息，之后一直有效，不会形成委派关系，规则见[会话间的消息](#会话间的消息)。已连接电脑上的会话用 `--remote-reference "$B_PEER:$SESSION_ID"` 引用，只能读取，不能回复。

### Runtime 与会话

`runtime list` 立即输出目录快照。Claude、Codex、agy、Grok、Cursor 和 Pi 即使没有安装也有固定 ID。`discovering` 表示正在探测，`ready` 表示探测成功，`not-installed` 表示未安装，`not-logged-in` 表示原生确认未登录，`failed` 附单行 `discoveryError`。能读到时返回 `cliVersion`。重复列出目录不会重试，`runtime refresh` 只刷新指定 ID，并发调用共用一次探测。新建会话、委派和交接只等待目标驱动。

内置 CLI 按 `PATH` 顺序查找。用 `--shell-env` 启动时，还会在 `PATH` 末尾补上常见安装目录，例如 `~/.local/bin`、mise shims、Homebrew、`~/.claude/local` 和 `~/.gemini/bin`。第一个程序探测失败，且 `--version` 不能正常退出时，改用下一个能运行的，会话、额度查询和更新都沿用它。每次探测都会重新选择，前面的恢复后换回。全都运行不了时报 `failed`，不报 `not-installed`。桌面应用自带的 CLI 不在查找范围内。

`defaultModelId` 是不选模型时会用的模型，总是 `models` 中某项的 ID，只在探测时读取，不另起进程或请求：Claude 取 `ANTHROPIC_MODEL` 或用户 `settings.json`，都没有时用清单的默认项；Codex 取用户 `config.toml` 顶层的 `model`，没有时用目录默认项，设了 `profile` 时不给；Pi 取用户 `settings.json` 的 `defaultProvider` 与 `defaultModel`；agy 和 Grok 取 ACP 会话的当前模型。Cursor 的只读目录没有当前模型，不提供默认值。读不到或不在清单中就不给。项目级配置不计入。

目标不可用会分别报 `RuntimeNotInstalled`、`RuntimeNotLoggedIn` 或 `RuntimeDiscoveryFailed`。

认证探测不调用模型。Claude 检查初始化账号，Codex 用 `account/read` 且不请求刷新令牌，ACP 以原生明确拒绝认证为准。Pi 返回空目录时用 `auth check --no-refresh` 核对当前提供方，不请求凭据。空目录本身不能证明未登录。

需要持续更新的客户端发送 `{ "type": "ListRuntimes", "subscribe": true }`，收到列表后按 `RuntimeUpdated.runtime.id` 替换对应项。传 `false` 取消，重连时重新订阅。创建会话需要 Runtime ID，可选已登记的项目 ID。下面示例中的模型和选项需以本机返回的列表为准。

```sh
tenon session create --project "$PROJECT_ID" --runtime "$RUNTIME_ID" \
  --model "$MODEL_ID" --option effort=high --permission-mode approval-required --plan
tenon send "$SESSION_ID" "继续原计划"
tenon send "$SESSION_ID" "实施" --model "$MODEL_ID" --option effort=high \
  --permission-mode auto-accept-edits --no-plan
tenon send "$SESSION_ID" "使用默认设置" --reset-config
```

- 新建时省略模型和选项沿用原生设置。权限没选过的定为 `auto`，不支持就用 `approval-required`，只有一档的用那一档，例如 Pi 是 `full-access`，并写回会话配置。旧会话在下次发送时补上。`send` 不带配置时沿用会话配置，带任何配置时整份替换，`--reset-config` 发送 `{}`，权限回到默认档。`--option` 可重复，必须与 `--model` 同用。布尔值用 `true` 或 `false`。配置和输入同一事务提交，在 `TurnStarted.turn.config` 回显。未支持的权限或计划模式报 `UnsupportedCapability`，未声明的模型和选项报 `InvalidSessionConfig`。
- `watch` 每行输出一个 JSON 事件。需审批或提问时，另开终端用 `item.id` 回答。审批只接受该条目 `options` 列出的 `allowOnce`、`allowSession`、`allowAlways`、`deny`、`cancel` 子集。选择 `allowSession` 或 `allowAlways` 前先看条目的 `grant`：会记住哪些操作、对本会话、本项目还是全部项目生效。原生端没说明的部分不填。修改文件的审批用 `diffs` 列出将要做的改动。用户作答后 `answeredOn` 记录所用设备：本机 socket 记这台电脑，局域网客户端记配对名称。
- 协商 `questionSkipping` 后，用户可以发送 `SkipQuestion { sessionId, questionId }` 跳过带 `canSkip` 的原生问题和统一提问卡。`SendTurn` 和 `SteerTurn` 的 `skipQuestions` 只带提交时看到的本对话问题 ID。密文、审批、MCP 表单和网址不接受跳过。未协商时保留原来的回答方式。
- Codex 同步提问只回传已答项，异步提问等插话回显。Claude 只结束这次提问工具，Pi 取消扩展提问。点“跳过”时用原生回调或 Tenon 事件告知没有选择，直接发送时不重复通知。处理完的原生条目标记 `expired` 和 `skipped: true`，旧版也能清除待办。
- `answer` 按选项 **ID** 提交，支持重复 `--select` 和同时 `--text`，是否允许由题面决定。密文题的 ID 含 `:secret:`，只从标准输入读取。终端输入不回显，管道输入去掉最后一个换行。密文题带选项时用 `--stdin-json` 从标准输入传入含 `selected` 数组和 `text` 字符串的对象。避免把密文放进命令行或 shell 历史。原文仅用于活跃回调及本轮回显过滤，事件、快照、幂等回执只保留已答状态。原生服务自身的数据保留规则由相应 harness 管理。
- `daemon stop --if-idle` 经本机连接发 `StopDaemon`。Windows 确认中断后也用这个请求，带上目标进程号，由后台完成清理。其他平台的 `daemon stop` 先握手，再读取私有目录中的 `daemon.pid` 发 SIGTERM。

- `run/` 权限 0700，`run/daemon.sock` 权限 0600。同一目录只能有一个监听者。macOS 上完整 socket 路径不得超过 103 字节。
- 换了 daemon 版本后第一次启动时，先把数据库备份为 `data/tenon.db.backup-<原版本>` 再打开，`data/tenon.db.version` 记录最近打开它的版本。复制前已取得监听权，并把 WAL 并入主文件、关闭连接。在 APFS 上是写时复制，不占额外时间和空间。备份失败则不启动。新版连续运行一分钟后删除备份。在此之前换回原来的版本，原来的版本启动时用备份还原，之后写入的内容不保留。远程更新、SSH 更新和桌面端更换 daemon 都适用。0.2.0-alpha.5 及更早的版本不会还原，需要停止 daemon 后手动用备份覆盖 `tenon.db`，并删除同名的 `-wal` 和 `-shm`。
- `data/tenon.db` 使用 `node:sqlite`、WAL、`synchronous=NORMAL` 和 SQLite 自动检查点。业务协议 v4 要求 `user_version = 4`。旧库无法推断委派授权，启动时明确拒绝，保留文件原状。开发期验证请使用新的 `TENON_HOME`。写入、更新投影和记录回执共用同步事务，提交后通知客户端。会话、轮次和条目的起止时间统一在这里写入，规则见 [protocol 会话事件](../protocol/docs/events.md#时间)。
- 每个 Session 同时只有一个活动 Run，每个 Run 同时只有一轮。原生进程在空闲时退出，下一次 SendTurn 先用原生 ID 续接并新建 Run，尚未发过输入的空会话可以重开。重启后仍沿用原工作区，原生分叉即使没有新输入也必须续接已经复制的上下文。续接失败时不提交输入。轮次一经提交，即使接收回执前断线也不会自动重发。daemon 异常退出后，重启会把未结束的轮次和运行标为 failed。
- 取消后给原生端 2 秒收尾。超时后按父子关系和进程组终止该会话的进程树，轮次结束为 `cancelled`，下一轮重新续接。Pi 先限时清队列，即使失败也发 `abort`。

### 更新

本机和已配对的用户客户端协商 `remoteUpdate` 后，用 `GetUpdateStatus` 和 `StartUpdate` 更新这台电脑的后台服务（`daemon`）或桌面 App（`app`）。委派连接、MCP 和插件不能使用。判断顺序、阶段和结果码见 [protocol 更新电脑](../protocol/docs/v4.md#更新电脑)。

| 路径 | 内容 |
| --- | --- |
| `src/update/index.ts` | 受理请求、查询记录、补上中断的结果 |
| `src/update/job.ts` | 启动和查询独立任务，macOS 用 launchd 一次性任务，Linux 用 `systemd-run --user` |
| `src/update/worker.ts` | 任务入口 `tenon update-worker`：下载、校验、替换、确认和还原 |
| `src/update/mac-incremental.ts` | macOS 组件打包、目录摘要和隔离重组，供桌面端与更新任务共用 |
| `src/update/source.ts` | 发布仓库地址和 App 位置，固定在代码里，没有配置项和环境变量 |
| `test/smoke/update.mjs` | 真实进程测试，用法见文件开头 |

- 下载地址由发布仓库、目标版本和固定文件名拼出。下载用 `curl`，代理取自登录 shell 的环境变量。摘要不对、签名不对或包内版本与清单不同都记 `verificationFailed`。
- 记录存于 `$TENON_HOME/update-records.json`，保留最近 20 次。进行中占用 `$TENON_HOME/.updating`，与 SSH 更新脚本互斥。SSH 更新进行时两个组件的 `blockedReason` 为 `updating`。
- 更新后台服务：单独安装的 Mac 用 `daemon-arm64.tgz`，Linux x64 只用 `daemon-linux-x64.tgz`，缺少对应包时保留原版，随 App 安装的从校验通过的 App 里取出运行时，都放进 `runtime/<版本>`，不动 App。停止由旧 daemon 用 `--if-idle` 判断，新版 20 秒内没有握手成功就换回旧版。装了登录项的由登录项启动，登录项随之指向新版。成功后保留新版、上一版和 App 自带的版本。
- 更换期间，其他地方执行的 `daemon start --detach`（如已打开的 App 重连）会等更换结束，不会抢先启动旧版。
- macOS App 和随包后台都优先复用本地相同的框架和依赖。Electron 主框架摘要一致时下载包含新版 Helper 的 `Tenon-arm64-incremental.tgz`，依赖变化时追加 `Tenon-arm64-modules.tgz`。在临时目录重组，整树摘要、签名和包内版本都通过才交给原换包流程。旧清单、框架不匹配或增量失败时改用完整的 `Tenon-arm64.zip`。
- 更新 App：只处理 `/Applications/Tenon.app`。App 开着时发 SIGTERM，等它退出后替换，再在后台打开，30 秒内没有写入 `TENON_UPDATE_DIR/ready` 就还原。30 秒内没退出则不替换，记 `failed`。App 没开时只换文件。
- 系统不允许修改 App 时记 `confirmationRequired`。用户需要在“系统设置 → 隐私与安全性 → App 管理”中允许后重试。
- 日志只记组件、版本、阶段和结果码。

### 自动命名和输入建议

每台 daemon 在自己的 `config.json` 保存 `assist.title` 和 `assist.suggestion`，缺省均为 `auto`。本机和已配对的用户客户端协商 `assistSettings` 后可读写标题设置，读写建议设置还要协商 `inputSuggestions`。可单独修改一项或同时修改两项。peer 和 MCP 不可用。

```sh
tenon assist status
tenon assist set --title auto
tenon assist set --title model --runtime "$RUNTIME_ID" --model "$MODEL_ID"
tenon assist set --title off
tenon assist set --suggestion model --runtime "$RUNTIME_ID" --model "$MODEL_ID"
tenon assist set --title auto --suggestion off
```

创建普通会话时省略 `--title`。首次 `send` 立即显示首个非空行的前 40 个 Unicode 码点（`titleSource: "prompt"`）。首轮启动后，daemon 在后台同时接收原生标题和尝试一次独立命名，不阻塞首轮或续聊。结果通过 `SessionUpdated` 和列表变化通知交付，来源为 `generated`。

原生标题先到就停止独立命名。若模型先返回，立即显示它的标题，首轮中或结束时取得的原生标题可以替换它一次。之后不再自动改名。首轮失败、取消、daemon 关闭或用户改名都会停止未完成的命名。创建或分叉时指定的标题和 `session rename` 均为 `user`，委派标题为 `delegation`，都不会被覆盖。

- 默认 `auto` 从当前 Runtime 实际目录中选轻量模型。Pi 限当前 provider。远端 Run 不自动调用项目机上的模型。缺少可用模型、调用失败或 20 秒超时都不重试，仍接收首轮的原生标题。两者都没有时保留首句。
- `model` 使用指定的本机 Runtime 和模型。**选择其他提供方会把首条消息的片段发送给该提供方。** 额外调用只取最前面的 2000 个 Unicode 码点，不带历史、附件、工具、用户 MCP 和 hooks，使用独立临时目录和无存档会话。消息经过转义并放在命名请求的分隔标签内。模型返回多行或整段回答时保留原标题。有效标题去掉外层引号并限制为 60 个码点。
- `off` 关闭 Tenon 额外的模型调用，同时取消正在进行的独立命名。首句和 harness 自带标题仍显示，重新开启不会补发。

| harness | 原生标题来源 | 首轮期间的额外调用（`auto`） |
| --- | --- | --- |
| Claude | Agent SDK `getSessionInfo` 的 `customTitle`，排除附件标记、Tenon 事件和未命名分叉的占位标题 | 独立 `query`，安全模式、空工具、`persistSession: false`，自动选择 Haiku |
| Codex | `thread.name` 和 `thread/name/updated.threadName` | 独立 app-server 确认 `ephemeral`、`isolatedDynamicTools` 后用低推理档发送一轮。优先按目录顺序选 Luna、mini 或 nano |
| Pi | `get_state.sessionName`，包括扩展设置的名称 | 单独启动 RPC，使用 `--no-session --no-tools --no-extensions --no-mcp` 等隔离选项，复核模型和无存档状态 |
| agy | ACP `session_info_update.title` | 无 |
| Grok | ACP 标题或该会话 `summary.json` 的 `generated_title` | 无 |

Claude 独立命名从用户设置读取 `env` 和 `apiKeyHelper` 等认证配置。`--safe-mode` 关闭用户的 CLAUDE.md、插件、hooks、MCP 和技能，`verbatimPrompts` 阻止展开文件引用和命令。CLI 仍执行管理员策略和强制插件的 hooks。

独立命名和建议每次都在 `TENON_HOME/run/assist` 下新建私有工作目录，调用结束即删除。daemon 取得监听权后清理上次异常退出的残留，正常关闭时也会清理。

Codex 用空的 `CODEX_HOME` 启动一次不发请求的 app-server，初始化本次调用的 SQLite 索引，避免回填已有会话。随后用用户原有的配置和认证启动独立进程。两个进程都用 CLI 参数将 `sqlite_home` 指向本次临时目录，防止用户配置覆盖环境变量。关闭向上查找项目配置，临时线程跳过 API 模型目录探测，仍要核对实际模型和隔离状态。Pi 沿用 `PI_CODING_AGENT_DIR` 的 `models.json`、`auth.json` 和环境变量。两者都支持用户配置的 provider 和服务地址。Pi 独立命名不加载扩展，仅由扩展注册的 provider 无法用于命名。

独立调用失败时，daemon 的 `Title generation failed` 信息日志只附带 `harness`、`model` 和失败类别 `kind`，不包含消息、标题、凭据或原始错误。正常取消不记录失败。

协商 `inputSuggestions` 后，客户端可用 `SuggestInput { sessionId, turnId }` 拉取最新一轮的下一句建议。响应为 `InputSuggestion { text? }`，没有建议时省略正文。只处理最新 Run 中正常结束的最新轮次。只读子会话、受托会话和插件唤醒的轮次不提供建议。同一轮并发读取共用一次调用，结果只在内存中缓存，换轮或改变建议设置即失效。

- Claude 的普通会话启用 SDK 的 `promptSuggestions`，沿用 Claude 的用户设置、环境变量和额度限制。SDK 在 `result` 后才可能给出建议，读取最多等 3 秒，不影响轮次结束。首轮、计划模式等情况下可能没有建议。自动模式下 Claude 没给就不补调。关闭 Tenon 生成仍接收原生建议。
- 没有原生建议时，`auto` 对 Codex 和 Pi 沿用自动命名的小模型选择规则，远端 Run、agy、Grok 和 Cursor 不自动调用。当前 agy、Grok 的 ACP 接口没有提供下一句建议。指定 `model` 可以让其他本机 Runtime 代为生成。
- Tenon 仅在用户客户端请求后调用独立模型，限时约 20 秒。只从同一轮取最后一次用户输入的前 2000 个码点和最终回复的末 2000 个码点，排除工具、思考、附件及注入内容。**指定其他提供方会把这些片段发送给它。** 空、多行或超过 200 个码点的结果不显示。建议失败日志只记分类，不记对话和输出。超时记为 `timeout`，没有可用文本记为 `empty_result`。

## 输入框命令

协商 `inputCommands` 后，`ListCommands { sessionId? | projectId?, runtimeId? }` 列出能放在消息开头的命令。`source` 分四种：

- `tenon`：`new`、`handoff`、`stop`，由客户端执行，没有 `text`。
- `plugin`：已启用插件在清单 `contributes.commands` 里声明的用户命令，写作 `/<插件 ID>:<命令名>`。发送时 daemon 把它换成清单里的 `prompt`，后面的参数另起一段。历史保留用户输入的原文，不常驻注入。所有内置 Runtime 都能用。
- `runtime` 和 `skill`：Runtime 自己的命令和用户技能。`text` 是填入输入框的原生写法，驱动按命令选择原生接口。

| Runtime | 来源 |
| --- | --- |
| Claude | SDK 初始化结果的 `commands`。自带命令只保留 `compact`、`context`、`usage`、`init`、`code-review`、`security-review`、`simplify`，其余要在终端里用 |
| Codex | `/compact` 用 `thread/compact/start` 压缩当前线程，只能单独发送。回复为空，轮次 ID 取自 `turn/started`。本机 `/review` 用 `review/start` 审查未提交的改动，带参数时按指定要求审查。技能由 `skills/list` 列出，写作 `$name`，同名技能带路径 |
| Pi | `/compact` 调用 `compact` RPC，后面的文字作为 `customInstructions`。技能和提示词模板来自 `get_commands`。扩展命令可能需要终端界面，不列出 |
| agy、Grok、Cursor | 已打开会话收到的 ACP `available_commands_update`，去掉只对终端有意义的命令。协议不区分自带命令和技能，都归在 `runtime` |

列举不发消息，不产生模型调用。Claude、Codex 和 Pi 要启动一次 Runtime，同一 Runtime 和目录的结果复用 60 秒。agy、Grok 和 Cursor 通过会话推送命令，为了不留下空会话，只读同一目录里已打开会话的清单，没有时只列前两种。10 秒内没有结果或失败时返回其余命令，并标 `incomplete`。远程执行时按实际运行 Agent 的电脑报告的能力列命令，项目技能来自项目所在的电脑。Codex 的 `review/start` 无法指定远端环境，因此远程执行时只提供原生压缩和项目技能。

## MCP 表单与链接

Claude SDK、Codex app-server 和 ACP 的原生请求按一份请求一张卡片处理。表单通过 `tenon answer "$QUESTION_ID" --stdin-json` 提交，输入例如 `{"selected":["accept"],"text":"","mcpContent":{"count":0,"share":false}}`。即使是空表单也要传 `{}`。拒绝、取消和确认 URL 只传 `selected` 与空 `text`。多选提交选项 ID 数组，字段名保留原文。非法回答不会消耗回调。

链接只展示 HTTP(S) 目标，不自动打开。携带凭据或敏感票据的链接、无法表示的必填字段会被拒绝并报告 `UnsupportedElicitation`。只有明确的额外授权请求走审批，普通空表单即使带展示名和标题也要等用户提交。

敏感表单整份按密文处理。枚举用 `option:N` 作为 ID，只展示独立标签，缺少安全标签时拒绝表单。提交后屏蔽原工具的回显，整轮正文只替换至少 8 个 Unicode 码点的敏感字符串，数字、布尔值和短字符串不做子串替换。

## 无项目会话

`tenon session create --runtime "$RUNTIME_ID"` 省略项目时，会为每个根会话在 `$TENON_HOME/scratch/<会话 ID>` 分配独立目录，权限为 0700。`ListProjects` 和在线的 `project list` 返回 `kind: "scratch"`。同机委派默认沿用目录，交接、分叉和重启保留项目 ID 和文件。工作区不会自动清理。显式传入未知项目报 `ProjectNotFound`，私有目录无法分配或不安全报 `WorkspaceUnavailable`。

Super Agent 用同样的机制，目录在 `$TENON_HOME/agents/<会话 ID>`。负责的本机项目作为额外可写目录传给 harness，负责范围改变后在下次打开 Run 时生效：

| Harness | 传入方式 |
| --- | --- |
| Codex | 可写工作区档每轮的 `sandboxPolicy.writableRoots`，能不能联网沿用用户配置的 `sandbox_workspace_write.network_access`，默认不能。只读和完全放开两档不变 |
| Claude | SDK 的 `additionalDirectories` |
| agy 和其他 ACP | 声明了 `sessionCapabilities.additionalDirectories` 时随 `session/new`、`session/resume` 传入 |
| Grok、Pi | 不传。Grok 未声明这项能力，Pi 不限制目录 |

`auto` 档下，Codex 写这些目录以外的位置要经沙箱授权，由它的自动审查决定。agy 和 Grok 的 `auto` 档不限制写入位置，范围只靠说明约束。

## 无人值守

默认关闭。创建时可加 `--unattended`，或运行 `tenon session unattended "$SESSION_ID" on`，关闭用 `off`。开启后本会话及原生子任务已在等待和新到的审批均自动选择本次允许，其次选择本会话允许，不区分风险。只有持久许可或拒绝选项时仍等人处理。问答、表单和 URL 也等用户回答。审批记录中的 `decidedBy` 标明 `unattended` 或 `user`。不会切换原生权限或计划模式，退出计划模式仍等用户同意。

新委派在首次受理时继承父会话当时的设置，之后各自独立切换，普通交接新建的会话默认关闭无人值守。用 `session list` 查看当前值。

## Super Agent 设置

```sh
tenon session super-agent "$ROOT"
tenon session super-agent "$ROOT" --role "先核对项目范围。"
tenon session super-agent "$ROOT" --role-file ./role.txt
tenon session super-agent "$ROOT" --clear-role
```

不带选项时查看完整会话。`superAgentSettings` 只列出覆盖值，恢复默认后省略。总管派活、发消息和判断子任务的审批不受两个协作开关影响，也不用用户授权。`agentApproval` 只为兼容旧客户端保留，不再生效。

长期要求默认留空，不注入。`--role` 和 `--role-file` 二选一，按 UTF-8 读取文件，保留首尾空白和换行。最多 4000 个 Unicode 码点，空串和纯空白无效，用 `--clear-role` 清空。已送达的说明在当前上下文内保持原样，更换上下文后按新设置发送。

本机和已配对用户修改前须协商 `superAgentSettings`。会话须直接绑定声明 `coordinator` 的插件。停用后仍可修改，解绑后只保留设置，重新绑定并启用后生效。MCP、插件和 daemon 间连接不能修改。

头像用同一条命令的 `avatar` 设置，另须协商 `sessionOrganization`，CLI 不提供。可以是内置形象的名字，或 64 KB 以内的正方形 PNG、JPEG、WebP。图片存在数据库的 `avatars` 表，每个会话只留当前一张，会话里只带内容标识，用 `ReadAvatar` 读取。规则见[协议说明](../protocol/docs/v4.md#super-agent-头像)。

## 话题

话题是总管名下的另一段对话，用来和用户单独聊清楚一件事。它和主对话共用目录和负责的本机项目，创建时只继承非协调插件的绑定。话题不能分叉或更换上下文，也不能委派，用户 `@搭档` 时例外。规则、上限和错误码见 [protocol 话题约定](../protocol/docs/topics.md)。

```sh
tenon topic open "$ROOT" --title "登录方案" --message "比较两种方案"
tenon topic open "$ROOT" --turn "$TURN_ID"
tenon topic open "$ROOT" --continue "$TOPIC" --archive-previous
tenon topic open "$ROOT" --proposal "$ITEM_ID:$PROPOSAL_ID" --runtime "$CODEX"
tenon topic list "$ROOT"
tenon topic questions "$TOPIC"
tenon topic answer "$TOPIC" "$ITEM_ID" '[{"option":0},{"option":0}]'
tenon topic answer "$TOPIC" "$ITEM_ID" '[{},{"text":"保留两天"}]' "先试用"
```

- `--turn` 或 `--item` 从主对话的某条消息分出，`--continue` 接着旧话题开。两者都不用原生分叉，按[更换上下文](#更换上下文)的规则拼出带过去的内容，第一个条目列出明细。带来的消息仅供讨论，主对话的任务仍由主对话负责。从消息分出时只带截点之前的消息，更早的用 `read_history` 回读。
- 总管默认在主对话里解决，只有要反复讨论、又会占用大量上下文的事才用 `propose_topics` 提议，用户点“开始”才创建会话。同一提议只会开出一个话题，再次开始返回原来那个。
- 主对话可以自行跟进自己的话题和话题派出的任务。`list_sessions` 不传 `projectId` 时列出可见的话题和任务。用目标的 `sessionId` 读取、发消息或停止。归档后从列表隐藏，收到消息开启新一轮时自动恢复。停止只影响目标当前轮次及其下级，不归档。
- 主对话的消息标明来源，不代表用户同意，不授予 `@搭档` 权限，不回答或跳过提问卡。
- 话题始终启用提问卡，普通对话和 Super Agent 主对话可在“设置 → Agent”打开。用 `ask_questions` 一次问 1 至 4 个互不依赖的决策问题，随后结束本轮。如果前一题的答案可能让另一题失去意义，后一题留到下一批。每题给 2 至 3 个选项，界面自动标明首项为推荐，选项名称和说明里无需重复。没有未决问题就直接交回，无需再确认。
- `questions` 列出待答卡。用卡片的 `id` 调用 `answer`，按题目顺序给出 JSON 数组。选项从 0 起算，自己输入用 `{"text":"…"}`，留空用 `{}`。至少答一题，最后可附一段话。只点选也算发言，问答全文会写入 `quotes.md`。直接用 `tenon send` 发消息会跳过卡片，总管回复、插件唤醒不影响它。
- 待答卡计入“需要你”，不会阻止归档和接着开话题，仍留在原话题，重启后也能回答。等待期间再次提问或交回报 `SessionBusy`。多个设备同时回答，只有一个成功，其余报 `NotPending`。原生端明确拒收新一轮时恢复卡片和待送达的回执，接收后才失败则保留回答。发卡当轮立即回答或直接发消息跳过卡片时，daemon 等本轮结束后将消息作为下一轮首条输入。若卡片留到后台续写轮才作答，插话等原生确认后才更新卡片，收到 `SteerUnconfirmed` 时先核对送达情况。
- `questionBatches` 按连接协商，旧客户端仍能发普通消息。启用提问卡的 Run 关闭原生提问。Claude 用 `disallowedTools` 排除 `AskUserQuestion`，Codex 在线程配置中关闭 `request_user_input`，Grok 在 ACP 会话参数中传 `_meta.askUserQuestion: false`。agy 的 ACP 没有找到可用的单工具开关，Pi 的扩展交互照常处理。原生提问和 MCP 表单仍走 `question`。
- 本机和远端会话均按本次 Run 注册的 Tenon 工具设置免审批。发送提问、提交话题或任务结果、提议话题、把决定交给用户，以及查询项目、Agent、委派状态、历史、可见对话和内置记忆（`memory_list`、`memory_search`）的工具，以及内置插件的 `task`，在所有权限档位直接通过。提问仍须用户回答，执行时仍检查作用域。插件只有发起端标明来自内置插件才参与。
- Claude 用 `allowedTools`，Codex 在 `mcp_servers.tenon.tools` 下逐项设置 `approval_mode = "approve"`。Grok 在 `agent --no-leader stdio` 前逐项传 `--allow`，agy 用本次启动的 `--settings` 传 `permissions.allow`。agy 再发 ACP 请求时，核对本次服务、工具和操作，只选本次允许。Claude 和 agy 能核对参数时还放行 `memory_item` 的 read。没有开启协作审批时，`delegate`、`send_message`、`cancel` 和 `approve` 也放行。Cursor 没有接入，仍按它自己的规则询问。只支持按名称授权的接口保留混合工具审批，Pi 的 MCP 注册接口没有逐工具审批设置。不改外部配置。
- 话题用 `submit_topic` 交回。结论、证据和用户原话写到总管目录的 `topics/<日期-标题>/` 下，文件是 `conclusion.md`、`evidence.md`、`quotes.md`，再次交回时更新。用户原话从会话记录导出，不含总管写的第一句、会话间消息和 Tenon 的自动消息。
- 用户在话题里亲自发过消息才能交回，否则报 `InvalidArguments`。只发附件也算用户发言。
- `submit_topic` 的 `tasks` 必填，没有就传 `[]`，由协调插件直接记进主对话的账本。
- 交回把结论、后续任务和目录位置送给主对话，送出时附上主对话还没结束的委派 `unfinishedTasks`，没有就省略。主对话派出的本机任务给 `sessionId`，其他电脑上的和还没建会话的给 `delegationId`。话题派出的任务标 `fromTopic: true`，建好会话后才有 `sessionId`，回执仍交给话题。最多列最近 10 项，其余数量写在 `moreUnfinishedTasks`。
- 送达时机：空闲时开新一轮，正在回复时插话，不支持插话时等本轮结束，重启后补发。
- 话题里可以读主对话、它的私有记忆、负责项目的记忆和任务清单，不能写。
- Runtime 须支持会话级 MCP，否则不能开话题。

## 本机委派与回执

人的 CLI 入口始终可用。以下命令均输出 JSON，`--from` 指定发起会话，省略 `--project` 沿用其项目。`--task` 和标准输入二选一，管道保留原文。配置选项与 `session create` 相同。

```sh
tenon delegation status
tenon delegation approval on    # 协作需要审批，默认 off
tenon delegate --from "$ROOT" --id verify --can-delegate true --runtime "$CODEX" --project "$PROJECT" \
  --task "核对 README 里的命令" --notify after_turn
printf '%s' "检查构建" | tenon delegate --from "$ROOT" --can-delegate false --runtime "$CLAUDE" --stdin --notify none
tenon partner save "代码审查" --runtime "$CODEX" --model "$MODEL_ID" --option reasoning_effort=high \
  --description "只读审查改动" --instructions-file review.md
tenon delegate --from "$ROOT" --partner "代码审查" --task "审查登录改动"
tenon partner list
tenon partner remove "代码审查"
tenon delegation tree "$ROOT"
tenon send "$CHILD" "继续核对测试"
tenon delegation cancel "$ROOT" verify
tenon session cancel "$ROOT"
```

- `session create --can-delegate true|false` 默认允许委派。`tenon delegate` 省略 `--can-delegate` 时发送 `canDelegate: false`，只有显式传 `--can-delegate true` 才允许子会话继续派活。协议和 MCP 工具的 `canDelegate` 仍必填。未授权会话调用委派报 `DelegationNotAllowed`，超过五层报 `DelegationDepthExceeded`，禁止派回自己或上游。原生只读子会话没有委派权。
- 常用模型存在 `config.json`，按 Runtime 记，用 `SetFavoriteModels` 整体替换。规则见 [protocol 的说明](../protocol/docs/events.md)。
- 搭档存在 `config.json` 的 `partners`，`partner save` 按名字新建或整体替换，`--rename` 改名。`tenon delegate` 用 `--partner` 时不填 `--runtime`，另传的模型和权限只替换这一次的配置。规则见 [protocol 的搭档约定](../protocol/docs/v4.md#搭档)。
- 用户消息的 `partners` 是 `@` 过的搭档。授权只从已保存的用户消息读取，在 `Runs` 里集中判断（`mentioned`、`delegation`、`available`、`requirePartner`）。原本没有委派工具的会话下一轮换上同一套工具，只能派给 `@` 过的搭档，`canDelegate` 必须为 false。话题只能派到主对话负责的本机项目。CLI 不提供 `@`。
- `--id` 缺省生成 UUID。相同发起会话与 ID 的重试返回最新状态，参数改变报 `DelegationConflict`。委派总是新开带 `delegatedFrom` 的普通会话，委派工具要求任务首行简述要做的事。标题略过开头的项目和路径说明，取首个非空行的前 80 个 Unicode 码点，首轮输入保留任务原文。根深度 0，最多派到第五层。根可查看整树元数据。取消逐层传递，包含空闲节点下仍在工作的分支。
- 缺省优先 `auto`，目标不支持时用 `approval-required`，再没有就用它唯一的一档。委派记录和每轮回执在 `permissionMode` 中写实际档位，无法映射时显示 `runtime-default`。显式指定不支持的权限会失败。
- 协作默认不需要审批，派更高权限的会话直接启动。开启“协作需要审批”后，本机和跨机委派中，只要新会话的实际权限更高且尚未获准，即使使用同一 harness，也先返回 `queued` 且 `permissionRequest` 尚无决定的委派。例如从 `auto` 派给同一 harness 的 `full-access` 会话，或派给只有 `full-access` 的 Pi。harness 自带的子 agent 不经过此授权。用户运行 `tenon delegation decide "$ROOT" "$DELEGATION_ID" allowOnce` 授权一次，也可选择 `allowSession` 或 `deny`。本会话许可按发起会话 ID 自动批准后续升档，跨项目、机器、harness 和重启保留，不改变父会话档位。拒绝或取消均不创建子会话。无人值守和上级 agent 不能代答。用户 `@` 过的搭档和总管派出的不经过此授权。`@` 搭档时 harness 自己对 `delegate` 工具的询问仍按 harness 的规则。跨机委派看发起方电脑的开关，目标电脑授予的范围始终有效。
- 子轮次结束时在直接上级原位更新委派条目，逐轮递增 `revision`，保留最终答复原文。默认 `after_turn` 等上级当前轮结束再唤醒，`steer` 插入忙碌的上级并等原生确认，不支持时发起就报错。两者在上级空闲时启动通知轮，带“Tenon 委派回执”数据标识，不生成用户消息。`none` 只更新状态与版本。级联取消不会重新唤醒正在取消的上级。
- Super Agent 直接派出的子会话另有 `submit_result` 工具和一句说明，唤醒 Super Agent 的消息只带提交的摘要，全文留在回执和子会话。漏交时在子会话追加一次提醒轮，仍未提交就截取最后回复的 1200 个字符并注明。用户直接发起、取消、出错或还有后台任务的轮次不提醒。跨机委派相同，对端版本旧时由本机截取。
- 待送达的回执和插件提醒存在 SQLite，重启后补发，不重复送达。交给原生端时才算送出。轮前插件失败，或 Agent 没有任何回应就断开、拒绝这一轮时保留待送，等该会话下次有动静或重启后再送，不原地重试。daemon 退出时仍在运行的 Super Agent 子任务记为取消，重启后通知。
- 重启时依据本机轮次对账，未开轮的启动中断记失败，已开轮的中断补失败回执。结果不可核实时保留 `unknown`，不自动重跑。详细状态与错误码见 [protocol 委派约定](../protocol/docs/delegation.md)。

## 跨机配对与委派

[双机验收脚本](test/cross-machine/README.md) 覆盖 E01–E15，E16 真实驱动需单独开启。

A 发起委派，B 执行。B 先按下文开启[局域网监听](#局域网直连)或 [relay](#经-relay-连接)，两个都开也可以，再登记 Git 项目并用 `tenon pair` 生成一次性邀请。A 只需运行本机 daemon，无需开启监听或 relay。通过可信渠道传递邀请，避免在命令行参数和 shell 历史中留下链接。

```sh
# A 查看本机身份，运行 pair 后粘贴链接或完整邀请 JSON，按回车。终端不回显。
tenon peer identity
tenon peer pair --stdin
tenon peer list

# B 核对 A 的固定公钥，查看授权
tenon peer list
tenon peer grant -- "$A_PEER"

# A 等 B 状态变为 online，列出 B 授权的项目和 Runtime
tenon peer list
tenon delegation targets --from "$ROOT" --peer "$B_PEER"
tenon runtimes --include-remote --from "$ROOT"

# A 选择可执行的目标项目，按分支派发。也可以用 --commit 指定完整提交 ID
tenon delegate --from "$ROOT" --id verify --peer "$B_PEER" --runtime "$B_RUNTIME" \
  --project "$WRITABLE_PROJECT" --branch feature/m2 --task "运行测试并报告结果"
tenon delegation tree "$ROOT"
tenon delegation cancel "$ROOT" verify
```

- 首次接受邀请并完成关联后，A 到 B 的出站默认开启，B 默认授权 A **full**。派任务和运行命令的权限单向，工作台和会话回读双向互通。重连、重启和同一公钥重复关联保留两端的开关和限制。自动授权只随新客户端配对生效一次。B 忘记来源或 A 更换 daemon 公钥后，重新关联保持关闭，需 B 本机用户手动启用。B 撤销客户端后，再接受新邀请会建立新授权。
- `peer grant` 只带来源公钥时查看授权。`--enabled true|false` 改变开关。授权不分档位和项目，升级前调低过的来源会变为关闭，需要时重新打开。参数中的 `--` 让以连字符开头的公钥也能作为位置参数传入。
- 开启协作审批时，还要检查发起会话的档位和上述用户授权。A 可用 `--device "$B_DEVICE"` 选择设备，重名时用 `--peer`。省略 `--project` 时按 Git 远程地址匹配，多个匹配或无可识别来源时须显式指定 B 的项目 ID。
- `--branch` 和 `--commit` 互斥，默认使用 A 当前 HEAD。B 在独立的 detached worktree 开工。默认不拉取，遇到 `RemoteCommitMissing` 或 `RemoteBranchMissing` 先确认已经推送，再加 `--fetch` 重试，让 B 从项目已配置的 remote 拉取缺失对象。B 没有登记项目时不能委派。
- 默认不允许子会话继续委派。显式传 `--can-delegate true` 也只允许它在 B 本机派发。离线不排队，派出后断线显示 `unknown`，重连后核对。从 relay 切到直连不算断线，见[电脑之间的连接](#电脑之间的连接)。重试沿用相同 ID 及参数。
- A 的委派卡片汇总 B 上受托会话、本机再委派的各级后代和原生子任务的审批、提问与阻塞。双方协商 agentApproval 且 A 有作答权限时，B 仅为直接下级推送待批摘要。题面和命令或关键参数分别最多 600 个码点。上级可以批准一次或交人，其余待办只传定位引用，人直连 B 处理。各会话独立清除待办，受托轮次结束后仍可看到后代的待办。
- A 用 `tenon peer disable -- "$B_PEER"` 关闭出站，B 用 `tenon peer grant --enabled false -- "$A_PEER"` 关闭入站授权。`tenon peer forget -- "$PEER"` 移除本机登记。B 如需同时撤销用户配对，用 `tenon clients revoke "$CLIENT_ID"`。

### 其他电脑的项目和会话

A 主动连接 B 后，可以通过 `remoteProjects` 使用 B 上的项目。两边都能按需回看本轮 `@` 的会话，包括无项目会话。正向回读沿用 `remoteProjects`，反向需要 `resourceAccess`。派任务、管理项目和运行命令仍限主动连接的一方。`ListRemoteProjects { linked: true }` 只列出当前连着的电脑，含入站连接，项目列表为空。

- `tenon project list --remote` 列出已连接电脑的项目和连接状态。带 `sessionId` 查询时还包含该总管已选、现在不可用的项目，`unavailable` 为 `offline`、`removed`、`revoked` 或 `unsupported`。
- 总管的绑定用 `remoteProjects` 记录电脑和项目。新选的项目需要 B 在线并核对存在，已选的在 B 离线后保留。两台电脑的项目 ID 可能相同，所以给模型和记忆用 `<peerId>:<projectId>`。
- 派到这些项目时，A 不需要有对应项目或提交。省略基线就从 B 的当前 HEAD 开始，未提交的改动不带入，也可以指定分支或提交。独立工作树、授权、层数、审批和回执与普通跨机委派相同。没有选过的项目返回 `PermissionDenied`。
- 移除已选项目时，尚未获准的委派一并取消，已经开始的不受影响。
- 总管可以列出这些项目最近 50 个未归档的主会话并读取内容，不能发消息。普通会话只能读取本轮 `@` 过的远端会话。回读直接走两台 daemon 之间的连接，本机不保存副本。
- 远端项目的项目记忆保存在 A 的 `$TENON_HOME/plugin-data/memory/`，不读写 B 的记忆。

## 远端 Run

### 远程执行

`tenon session create` 和 `tenon handoff` 传 `--peer <peerId>` 即选择远程执行，省略时用本机。`CreateSession` 和 `Handoff` 传 `remote: { peerId }` 时，B 使用自己的登录启动实现了 `RuntimeDriver.openRemote` 的驱动。A 保留会话、项目和审批。B 须开启对 A 的授权，A 须开启出站，并在本机通过 `SetRemoteExecution { peerId, runtimeId, enabled: true }` 单独启用该 Runtime。用 `GetRemoteExecution` 读取，`ListRemoteRuntimes` 同时列出支持情况和开关。默认关闭。目前支持 Claude、Codex 和 Pi。使用 Codex 时，项目所在的 A 需要安装 Codex CLI，无需登录。运行模型的 B 需要使用文件凭据存储（`cli_auth_credentials_store = "file"`）。

- B 的 cwd 是 `$TENON_HOME/remote-runs/` 下的空目录。驱动在打开时调用 `host.project(rules, skillDirs)` 获取 A 的 cwd、平台和指定的规则文件及技能，打开后通过同一连接调用文件、搜索和命令工具。驱动负责替换原生工具、按会话档位审批，禁止降级成本地执行。
- Pi 的工作目录固定为 B 的 `~/.pi/agent/sessions/--tenon-remote--/`，会话记录也在这里，以离线模式启动，不安装 B 设置里缺少的包，也不刷新模型目录，沿用已缓存的。技能只读项目的 `.pi/skills` 和 `.agents/skills`，A 的 `.pi/settings.json` 里 `skills` 声明的目录不加载。
- A 在会话的实际工作区启动 Bash，文件和命令均按本机用户权限访问。UTF-8 文件、项目规则包、搜索结果和命令合计输出分别限 8 MiB。每个 Run 最多并行 32 个调用。断线时杀掉命令进程组，写入和执行中的调用报告结果不明，不重试。
- 搜索优先用 rg。没有 rg 时用 Git 列出已跟踪和未忽略的文件，普通目录用 Node glob 跳过隐藏目录和 `node_modules`。内容搜索使用逐行 JavaScript 正则，跳过超过 8 MiB、不可读或含 NUL 的文件，正则语法和输出路径格式可与 rg 不同。
- 文件、Git、终端等插件在 A 运行，照常拿到会话的实际工作区。
- 不能使用时返回专门的错误码，见[协议](../protocol/docs/plugins.md#远程执行)。

### 会话与续接

客户端协商 `remoteRun` 后向 A 发送 `ListRemoteRuntimes`，按 `peerId` 和 `runtime.id` 选目标。交接时省略 `remote` 就回到本机。最近一个 `RunStarted.run.peerId` 标明当前执行机。

- 会话、事件、审批、提问、原生子会话和 MCP 授权都在 A。B 在 SQLite 的 `hosted_runs` 保留续接记录，不创建项目会话。
- B 用本机账号和 `tenon mcp --remote-run <句柄>`，只展示 A 为该 Run 声明的工具。调用经原连接回到 A，按打开时的清单与当前 Run 权限校验。断线后 B 取消在途轮次，A 记失败，下次发送用 `resume: true` 续接原生记录。

## MCP 与注入量

```sh
tenon delegation tools on --session "$ROOT"
tenon injections "$ROOT"
tenon delegation tools off --session "$ROOT"
tenon delegation tools on
tenon delegation tools off
tenon mcp --session "$ROOT"
```

两个协作开关都按电脑保存：

- `delegation tools`（与其他 Agent 协作，默认开）关闭后，普通会话不再有派活和发消息的工具。`@` 的会话只能读，`@` 的搭档仍能派。总管不受影响。已派出的任务继续跑完，回执照常送回，子任务的审批改由用户处理。
- `delegation approval`（协作需要审批，默认关）关闭时，派活和发消息都不问用户，子任务的审批先交给直接上级。有委派工具的会话增加 `approve`、`escalate` 和一条说明，分别估算 67、62、46 tokens。开启后工具立即收回，已打开的原生会话保留这条说明。`delegation tools` 关闭时这一项不生效。

上级只可附理由放行一次或交给用户，用户始终可以抢先处理。上级正忙且不支持插话时，审批等它这一轮结束再交给它。退出计划模式的审批始终由用户处理，无人值守也不代批。

交给模型的自动消息包在 `<tenon-event>` 里。`kind` 是类型，来源写在 `from`、`fromSessionId`、`fromTitle`、`fromComputer`，怎样处理写在 `reminder`，正文只放内容本身。会话的 `from` 有 `parent`（派活的上级）、`main`（话题的主对话）和 `peer`（互相认识的会话）三种。用户自己输入的不包。普通发送和插话依次传入事件、附件路径和用户正文。Super Agent 主对话里，协调插件提供 `task` 时，在用户消息和插话前加一段 `kind="ledger"` 的提醒，斜杠命令除外。界面、标题和历史只存原文，回放和整理上下文时这些内容归为模型产生的内容，不算用户原话。因此任务以 `/` 开头时不会触发原生斜杠命令。

子会话正在做上级派的活时，模型的原生提问不弹给用户，直接回一句话让它结束本轮，把问题和建议写给上级。上级选了 `--notify none` 时改为让它自己决定并写明假设。用户在这一轮说过话，或提问是密文、表单、网址确认时，仍交给用户。

## 会话间的消息

`send_message` 除了自己派出的任务，还能发给用户在这个会话里 `@` 过的本机会话，和给它来过信的本机会话。交接后关系跟着走，分叉不继承，其他电脑的会话只读。上级不收下级的来信，要写在最后的回复里。

- 对方空闲就新开一轮，正在执行就插进当前轮。不支持插话、停在审批或提问上、当前没有回信工具时先排队，等这一轮结束再送达，不算替用户回答。排队的消息重启后保留。
- 没有派活工具的会话收到来信后，下一轮起只多一个 `send_message`，约 100 tokens。

会话配置、绑定、无人值守和总管原地切换 Runtime 改变属性时，订阅者用 SessionUpdated 的完整会话替换旧值，回本机同时清除远端位置。

全局 `config.json` 的 `delegation.tools` 和会话偏好均默认开启。创建时可用 `--no-delegation-tools` 单独关闭。只有可写、有委派授权、两个开关都开启且支持会话级 MCP 时才注入委派工具。全局关闭保留会话偏好，`delegation status` 通过 daemon 查询。请在轮次间切换会话开关，有活动轮次时返回 `SessionBusy`。全局开关在新建或下一轮载入原生会话时生效，关闭时立即拒绝对应 MCP 调用。必要时换 Run 并续接原生历史。没有输入历史的空原生会话直接重开。

外部 harness 可手动把 stdio 命令设为 `tenon mcp --session <会话 ID>`，与 daemon 共用 `TENON_HOME`。Unix socket 只信任本机用户。托管进程还通过 `--run` 绑定 Run，外部进程在连接时绑定。旧 Run 失效后需重新接入。模型不能更换调用者或打开权限。

| 工具 | 范围 |
| --- | --- |
| `list_runtimes`、`delegate` | 查看能力，指定 `targetRuntimeId`、`delegationId`、`canDelegate` 和 `task` 在当前项目发起委派，可选 `group` 按名字指定对话分组 |
| `list_projects` | 仅协调会话和 `@` 过搭档的话题可用，列出授权项目 ID、名称和本机路径，其他电脑的项目另有 `computer`，不可用时有 `unavailable`。本机派发用 `projectId`，跨机匹配和取基线用 `sourceProjectId`（CLI 为 `--source-project`） |
| `session_reference` | 仅限用户在活跃轮引用的会话，其他电脑的会话只读。默认读最近一页，`cursor` 向前翻页。引导消息引用的会话也算在内 |
| `list_sessions`、`read_session` | 授权项目中的本人会话及后代。总管还可列出和读取自己的话题及其任务，只读查看所负责的远端项目里的会话，远端不支持 `query`。`read_session` 传 `sessionId` 时默认返回最近五轮的主线和子任务摘要，单页最多约 24,000 个字符。传 `delegationId` 时由本机 MCP 用 `ReadDelegation` 读取当前负责的委派最新回执的全文，加传通知里的 `revision` 返回那一版，跨机也可用。用 `cursor` 向前翻页，`query` 查找关键词 |
| `submit_result` | 仅 Super Agent 直接派出的子会话可用，为当前轮提交结果摘要，独立于委派开关 |
| `propose_topics` | 仅总管可用，一次提议 1 至 5 个话题，不等用户 |
| `ask_questions` | 话题及开启提问卡的普通对话和 Super Agent 主对话，批量提问后立即结束本轮 |
| `submit_topic`、`read_session` | 只有话题能交回结论。话题对主对话只有读取权限。话题有委派工具时只留一个 `read_session`，不传 ID 时读主对话 |
| `send_message`、`cancel` | 给下级发消息或取消工作。总管也可用 `sessionId` 操作自己的话题和话题派出的任务。`send_message` 还能发给互相认识的会话，见[会话间的消息](#会话间的消息)。发给其他电脑的任务时，对方的 Agent 不支持插话会报错，消息不送达。自己派出的本机任务可传 `sessionId` 或 `delegationId`，派到其他电脑的任务用 `delegationId` 指定，报错时返回 `messageId`，用它重试不会重复投递 |
| `get_delegation_tree` | 仅根会话查树 |
| `read_history` | 交接、分叉或更换上下文后有省略历史时提供，独立于委派开关 |

有对端开启出站时，`list_runtimes` 传 `includeRemote: true` 查询当前项目在在线对端的 Git 匹配结果。`delegate` 接受 `targetDeviceId` 或 `targetPeerId`，可选 `baseRef` 为 `branch:分支名` 或 `commit:完整提交ID`。只能选择匹配项目，不能要求拉取。Super Agent 的查询结果还有 `peers`（每台已登记电脑的连接状态，含离线）。目标离线时派发返回 `TargetOffline`，不排队，也不换电脑。跨机重试限当前 Run 派出的委派，查树和取消也允许接手的委派。结果通过直接上级的回执交付。Super Agent 派任务必须写明 `projectId` 或 `sourceProjectId`。

Domo 主对话每轮正常结束且没有后台工作时，`core/ledger-check.ts` 用小模型核对还没查过的用户消息：对照协调插件 `context.collect` 给出的未完成任务、本轮对 `task` 的改动和本轮回复，找出漏记的原话。引用在原话里找不到的丢弃。找到时按插件消息的路径交给 Domo，空闲时开一轮，正在回复时插话。每轮多一次小模型调用，漏记或误报时再多一轮 Domo。失败只记日志，消息留到下一轮，只存在内存里。改提示词后用 `TENON_REAL_LEDGER=codex:gpt-6-luna npx vitest run --silent=false test/ledger-samples.test.ts` 在真实模型上重测，会用掉额度。

`delegate` 的 `group` 在新任务的项目或它所在的项目分组里找同名的对话分组，有就加入，没有就新建，跨机时两台电脑用同一个 ID。不能进组时照常派出，返回的 `ungroupedReason` 写明原因。派出前会向已连接的电脑查询分组，最多等 5 秒。规则见[协议说明](../protocol/docs/delegation.md#指定对话分组)。

daemon 的 CLI、错误、通知、审批说明、工具定义、回执和回放模板统一用英文。用户任务、消息及原生工具返回的内容原样转交。插件也应使用英文编写工具说明、首轮提示和唤醒模板。

`tenon_guide` 是内核的只读工具，跟随基础说明开关，支持会话 MCP 时默认提供。关闭后立即拒绝调用，已有会话不清除历史说明。省略 `topic` 列出当前会话可用的主题，指定后按需返回英文用法。普通会话关闭工作台后仍可使用指南，目录不再列出产物和待办。指南中的 `replies` 主题始终列出数字卡、图表、用量条和方案对比的写法。客户端直接渲染回复和笔记里的 `ui` 代码块，不依赖工作台或基础说明。

按每四个 Unicode 码点向上取整估算，指南定义 61 tokens，六个工作台工具定义合计 1162 tokens（`publish_artifact` 295、`list_artifacts` 131、`read_artifact` 150、`create_todos` 200、`list_todos` 125、`update_todo` 261）。指南正文按需返回，`overview` 52、`artifacts` 535、`todos` 141、`sessions` 随会话能力变化（普通委派会话 91，含历史和引用 114）、`delegation` 113、`memory` 64 tokens。

七个委派工具按各自 `tools/list` 定义的紧凑 JSON 每四个 Unicode 码点向上取整后合计，关闭出站时估算 892 tokens，开启时 999 tokens。协作不需要审批时另加 175 tokens。关闭委派工具注入时为 0。`read_history` 单独计 71 tokens，回放按实际内容另计。目录和回执内容不计入工具定义。

同一算法下，受 Super Agent 委派的子会话增加 174 tokens，其中 `submit_result` 135，说明 39。`session_reference` 在有引用的 Run 增加约 81 tokens。Super Agent 的项目目录、来源项目参数和话题管理说明本机增加 113 tokens，开启跨机后增加 226 tokens，`propose_topics` 154 tokens，另计插件的 `task` 319 和说明 764 tokens，每条用户消息另附约 40 tokens 的记账提醒。话题默认没有委派工具，增加 `ask_questions` 220、`submit_topic` 293、`read_session` 79 和话题说明约 220 tokens（从消息分出时约 238，带过去的内容另计），总管启用的 `task` 和记忆工具照计。话题 `@搭档` 后再增加约 1167 tokens，其中工具 1016，说明 151。内置记忆在绑定它的会话中增加约 279 tokens，未绑定时为 0。以上均为定义估算，实际加载取决于 harness。

提问卡给每个话题增加约 280 tokens。工具定义 220，话题说明增加 60（不计总管名称，普通话题从 158 到 218，从消息分出时从 176 到 237，合计增加 281）。普通对话和 Super Agent 主对话默认增加 0，启用后约增加 260 tokens（工具 220，说明 40）。本机和跨机委派的子对话始终增加 0，有问题仍先交给上级。实际问答按消息另计。

`SteerTurn` 可带 `references` 和 `remoteReferences`，要求 `steerReferences`。运行中不能给模型增加工具，所以当前 Run 没有 `session_reference` 时，消息里会注明改用 `read_session` 读取，授权范围不变。委派工具也没有时返回 `TurnBusy`，消息不送达。明确没送达时撤回这次引用，送达不明时保留到本轮结束。`partners` 要求 `partners`，当前 Run 没有委派工具时同样返回 `TurnBusy`，没有确认送达就不授权。

所有驱动都只为当前原生会话传入服务，不写全局或项目配置。

- Claude Agent SDK 通过 `mcpServers` 随 `initialize` 传入，设置 `alwaysLoad: false`。Codex app-server 使用 `thread/start`、`thread/resume` 的 `config.mcp_servers`。
- agy 1.6.0 和 Grok 1.0.116 通过 ACP `session/new`、`session/resume` 的 `mcpServers` 启动 stdio 服务。只提供 `session/load` 的 ACP 端沿用同一格式。agy 切换完全放开时保留本次 Run 的服务参数。
- Pi 1.10.0 通过 `--extension` 加载随 daemon 构建的扩展，调用 `registerMcpServer`，工具使用 `deferred` 按需加载。未注入时不加载该扩展。Pi 对自定义供应商的 Responses 请求不带 `strict`，OpenAI 会按严格模式把可选参数改成必填，因此扩展在发送前给 Tenon 的工具补上 `strict: false`，已有的取值不改。

目标缺少 `sessionMcp`，或 ACP、Pi 打开原生会话后 10 秒内未请求当前 Run 的工具清单时，默认跳过委派工具，同一 Run 后续发送不再等待。`injections` 保留两级偏好，只统计当前生效的注入。原生会话没打开时（例如 daemon 刚重启），统计下一条消息会注入的内容。显式开启会话委派工具或交接、分叉超预算需要 `read_history` 时，缺少能力会返回 `UnsupportedCapability`（`capability: "sessionMcp"`）并保留原 Run。

`injections` 按实际工具定义 JSON 和回放提示逐项计算，每 4 个 Unicode 字符估算 1 token，逐项向上取整。`estimated` 恒为 true。说明按层列为 `prompt`，已进入当前原生会话的层在关闭后仍计入。无注入时为 0。延迟加载由 harness 与模型决定，清单总量不代表每次模型请求的实际用量。

### 会话说明

```sh
tenon instructions status
tenon instructions set --base off
```

用户客户端协商 `instructionSettings` 后，也可用 `GetInstructionSettings`、`SetInstructionSettings { base }` 读写基础说明开关，本机和已配对的客户端均可用，MCP 和 peer 不可用。关闭后新的原生会话不带基础说明，已有的原生会话保留。重新打开后，缺少它的会话随下一条消息补上。

另协商 `questionCards` 后，以上命令可独立读写 `instructions.questionCards`，如 `SetInstructionSettings { questionCards: true }`。未传入的开关保持原值。提问卡的展示和作答仍需 `questionBatches`。

- 普通对话和 Super Agent 主对话默认关闭提问卡。开启后独立于基础说明和委派工具，需 Runtime 支持会话级 MCP。改动在新建或下一轮载入时生效，不打断当前轮。关闭后恢复原生提问，已送入上下文的说明仍按下述规则计入，待答卡仍可回答或跳过。
- 任务回执和话题交回照常排队、插话或唤醒主对话，不替用户回答或跳过卡片。回执照常记录送达。已有待答卡时再次提问报 `SessionBusy`，只有用户发消息、作答或点“跳过”才结算卡片。

每个 Tenon 会话按固定顺序取以下各层，`injections` 逐层列出：

| 层 | `source` / `name` | 条件 |
| --- | --- | --- |
| 基础说明 | `tenon` / `base` | 默认开启，含委派说明约 203 tokens，没有委派工具时约 132 tokens，无会话 MCP 时约 55 tokens。开关存于 `config.json` 的 `instructions.base` |
| Domo 派活说明 | `tenon` / `domoDelegation` | 协调插件启用且主对话具备委派工具时，需要派活时用 Tenon 委派，原生子 Agent 只做简短查证。续接旧主对话时只替换冲突的普通委派规则，保留其他提示并随下一条输入补发一次。约 30 tokens |
| 结果提交说明 | `tenon` / `submitResult` | Super Agent 直接派出且实际注入 `submit_result` 的子会话，约 39 tokens |
| 审批说明 | `tenon` / `agentApproval` | 实际注入 `approve`、`escalate` 时，约 30 tokens |
| 话题说明 | `tenon` / `topic` | 话题，约 218 tokens，从消息分出时约 237 tokens |
| 提问卡说明 | `tenon` / `questionCards` | 开启提问卡的普通对话和 Super Agent 主对话，约 40 tokens。话题已有说明，不重复注入 |
| 搭档 `@` 说明 | `tenon` / `partnerMentions` | 用户在这个会话里 `@` 过搭档，约 105 tokens，没有 `@` 时为 0 |
| 插件说明 | `plugin:<id>` / `instructions` | 会话启用的插件声明了 `session.instructions` 时 |
| Super Agent 长期要求 | `plugin:<id>` / `roleInstructions` | 紧跟该协调插件的内置说明。仅给直接绑定且启用的总管，派出的子会话和话题不继承。默认增加 0 tokens，填写后按原文 Unicode 码点数除以 4 向上取整，单列并计入总量，不返回正文 |

| harness | 送达方式 |
| --- | --- |
| Claude | `systemPrompt` 预设的 `append` |
| Codex | `developerInstructions`，与用户配置里的 `developer_instructions` 合并 |
| Pi | `--append-system-prompt`，同时带上用户全局的 `APPEND_SYSTEM.md` |
| Grok | `session/new` 的 `_meta.rules`，由原生会话保存。`agent stdio` 会忽略 `--rules` |
| agy、其他 ACP、远端 Run | 放进 `<tenon-event kind="instructions">`，随首条消息发送，压缩后在下一条消息补发一次 |

- 同一原生会话的系统提示保持不变，续接时原样再传。中途新增的层随下一条消息发送一次，已有的层不因设置变化而改写或撤回。以斜杠命令开头的消息不附带说明和交接回放，两者都留到下一条。引用只对当轮有效，普通消息放在正文前，原生斜杠命令放在命令参数后。对话引用的 `title` 沿用选中时的标题，和消息条目保存的相同，回读只认 ID。
- 交接、重开等新的原生会话按当时的设置重新取。Claude 和 Codex 的原生分叉会沿用源会话的系统提示，只补发缺少或改过的层，已关闭的层要到压缩后才消失。
- Domo 主对话不加载用户的全局规则：Claude 设置 `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` 并关闭 `autoMemoryEnabled`，Pi 加 `--no-context-files`。Codex 的 `project_doc_max_bytes` 管不到全局 `AGENTS.md`，和 Grok、agy、Cursor 一样照常加载。话题和派出的任务不受影响。
- agy 压缩时不发 ACP 通知，按原生记录里的 `CHECKPOINT` 识别，并显示为压缩条目。

`TENON_SMOKE_V4=1 node test/smoke/v4.mjs` 使用隔离的临时工作区，以五轮真实输入验证两级 MCP 委派、无人值守、无项目会话和 Claude、Codex 原生分叉。运行前先构建并隔离原生配置目录，会消耗模型额度。脚本只报告模型返回的额度窗口。

## 会话分叉

`tenon session rename "$SESSION_ID" "新名字"`、`pin`、`unpin`、`archive`、`unarchive` 整理会话列表。归档把会话和它在本机的下级从列表收起，并退出它们空闲的原生进程，再发消息时按原生 ID 续接。历史、引用和回执不受影响，`session list --archived` 列出全部。自身或下级仍有活动时拒绝归档，重新开始一轮会自动恢复。若只剩原生后台命令或 Codex、Grok 的后台子任务，返回 `BackgroundRunning`。客户端经用户确认后可用 `UpdateSession { archived: true, stopBackground: true }` 停止后台工作再归档。移除项目仍会被运行中的命令或子任务阻止。

本机和已配对的用户客户端协商 `sessionActivity` 后，`ListSessions` 的结果带每个会话的活动摘要（最近一轮状态、结束事件序号、等用户处理的条目数、最近活动时间），订阅后只推有变化的会话。同时协商 `sessionOrganization` 时，Domo 主对话的 `lastUserMessageAt` 取自最近的用户消息，包含插话，排除插件唤醒和会话来信。摘要还带一句短文字，依次取要用户决定的事、正在做什么、最近的回复或出错原因，只有文字变化时每个会话每秒最多推一次。摘要直接查 SQLite，不读整段历史。CLI、MCP 和委派连接不使用。规则见[协议说明](../protocol/docs/v4.md#活动摘要)。

本机、直连和完整中继的用户客户端还可协商 `sessionOverview`。摘要补充未结束的委派、当前原生会话的主线请求时间、模型和缓存时长。`ActivityUpdated.notices` 只在发生新待办、完成或失败时带事件位置，客户端追平正文后再核对是否通知。列表重读不重放通知。摘要不推进正文游标，基础中继和旧端保持原有字段和权限。

用户客户端同时协商 `sessionManagement` 和 `readSync` 后，可用 `UpdateSession.readSeq` 在设备间同步已读位置。传 `TurnEnded` 的会话事件序号，撤销时写回旧值或传 `null` 清除。记录保存在会话所在电脑，缺省时沿用客户端本机记录。列表里的 `ActivitySummary.endedSeq` 可与 `Session.readSeq` 比较，详见[已读同步](../protocol/docs/v4.md#已读同步)。

协商 `snapshotPaging` 后，`GetSnapshot` 可带 `limit` 只取最近一段，再用 `before` 往前翻。每页按索引从新到旧逐行读，条数或单帧大小先到为止，不读整个会话。首屏另带窗口外未结束的条目。CLI、MCP 和委派连接不使用。规则见[协议说明](../protocol/docs/events.md#分页)。

`tenon session fork "$SESSION_ID" --turn "$TURN_ID"` 或 `--item "$ITEM_ID"` 选择分叉点，可传 `--title` 和 `--budget`。来源必须可写且空闲。按轮次取到 `TurnEnded`，按条目取到首次终态并排除在它之后插入的内容。新会话的 `forkedFrom` 保存来源、截止水位、方式和回放估算量。模型设置相同的原生分叉还保留截点内最近一次主线请求的时间和已知的缓存时长，供侧栏估算，不复制请求用量。

Claude 以原生消息 UUID 截断，支持已核对的首条输入、Agent 末块和轮次。Codex 以 `thread/fork.lastTurnId` 截到指定轮末，核对新线程的最后一轮。agy 1.6.1 只在声明 `session/fork` 且最新一轮的原生记录未变时分叉整段。跨 Runtime、没有精确标识或原生记录已不可读时改用回放。一旦发出原生创建请求，失败或无法确认新 ID 就报 `ForkFailed`，不重发也不再创建回放会话。

新会话沿用当前工作区、配置、委派授权和注入偏好，关闭无人值守，脱离原委派树，不复制插件绑定。总管和话题不能分叉，从总管的消息分出用 `tenon topic open`。分叉不回退文件，不自动发起轮次。分叉回放默认预算 16,000 token，首次发送前不会调用模型。新会话单独保存截止点内的主线前缀，再次分叉和交接也无法回读越过上游截止点的内容。

## 手动交接

```sh
tenon handoff "$SESSION_ID" --preview
NEXT_ID=$(tenon handoff "$SESSION_ID" --runtime "$TARGET" | jq -r .id)
tenon injections "$NEXT_ID"
tenon send "$NEXT_ID" "继续检查"
```

普通会话在轮次之间用 `Handoff` 切到新会话。新会话沿用项目、工作区、插件绑定、委派授权和注入偏好，关闭无人值守。目标配置选项与创建会话相同，省略时用目标默认值。原会话保留原 Run 并追加 `handoffTo`。未结束的委派和排队中的结果由新会话接手，通知、运行中审批和取消随接手者转移。原任务卡继续更新，`takenOverBy` 指向最后接手的会话，用户仍可从原卡取消。已送达的终态任务、插件消息、话题和交接后新派的任务留在原会话。总管和话题在原会话更换上下文，省略配置时沿用原配置。上次带入的内容还没送出、之后也没有新消息时不重新整理，不写 `contextRefresh`，直接带着那份内容打开全新的原生会话，空会话则什么都不带。

接手的委派保留原始父会话、任务 ID 和跨机键。接手过的任务 ID 不能复用，重名时用其他 ID 派发。

`PreviewHandoff` 只整理普通会话的历史。交接时重新整理，首条 `handoff` 展示来源和分段，随下一次普通输入发送一次。总计最多 32,000 估算 token，包含最近对话、更早的用户原话、最近一次压缩的正文（如有）、改过的文件、最近三轮的命令和成败、未结束和最近五个已结束的委派任务。连续交接直接整理各次交接前的原文。

超预算时为交接或分叉提供 `read_history`，按原顺序回读更早的主线。同一原生会话续接后仍可回读，重启也不影响。传回 `nextCursor` 续读，同一 `itemId` 的分片依次拼接。不会转交原始工具载荷、密文回答、内部思考或子会话日志。另一会话和旧 Run 的游标无效。

## 当前用户常驻服务

Apple Silicon Mac 或 Linux x64（glibc）上的普通用户可从带有 `install.sh` 的 Release 安装独立后台。以下命令使用最新正式版，内测版将 `latest/download` 换成 `download/v<具体版本>`。Linux 需要该版同时提供 `daemon-linux-x64.tgz`。

```sh
curl -q -fsSL --proto '=https' https://github.com/TenonADE/tenon-releases/releases/latest/download/install.sh | sh
```

安装脚本核对私有 Node 24 和对应平台的压缩包，启动服务，显示电脑名、Agent 状态和邀请命令。无需预装 Node 或 npm。默认入口在 `~/.tenon/bin/tenon`，可用时链接到 `~/.local/bin/tenon`。重跑会保留配置、身份、配对与对话，阻止降级。若该目录由桌面版管理，请在桌面版内更新。安装不生成邀请，准备好接入设备后运行 `tenon pair`。

如果当前 `PATH` 找不到 `tenon`，安装器会显示一行配置命令。以 macOS 默认的 zsh 为例，复制执行后会把命令目录加入当前终端的 `PATH` 并写入 `.zshrc`，重复执行不会重复写入。也可以跳过，直接运行 `~/.tenon/bin/tenon pair`。若已有其他程序占用 `tenon`，请使用安装器显示的完整路径。

macOS 在用户登录后启动。Linux 使用 systemd 用户服务，需要开机自启且退出 SSH 后继续运行时按提示启用 linger。缺少用户级 systemd 时仅临时启动，仍可在下次登录后用 `tenon daemon start --detach` 启动。服务管理不支持 root 和 Windows。若同一目录已有手动启动的 daemon，先运行 `tenon daemon stop`。

```sh
tenon service install
tenon service status
tenon service uninstall
```

- Linux：写入 ~/.config/systemd/user/，通过 systemd 用户服务启动，失败时重启。若需开机即运行、注销后继续运行，按提示自行执行 `loginctl enable-linger $USER`。没有 systemd 用户服务时用 `tenon daemon start` 前台运行。
- macOS：写入 ~/Library/LaunchAgents/，登录图形会话后运行，异常退出时重启，注销后停止。新版登录项不再重定向到 `daemon.log`。已有登录项在重新安装后生效，原文件保留。
- 三条命令使用相同的 `TENON_HOME`；非默认目录按绝对路径的短哈希区分。安装记录当前 Node、CLI 绝对路径和 PATH，环境变化或需要重启时再次 install。status 输出 JSON：installed、file、running 和 logs（日志目录）。running 表示服务管理器的运行状态，另用 `tenon daemon status` 确认 socket 就绪。
- 服务用 `tenon daemon start --shell-env` 启动：从登录 shell 读取一次 PATH、代理和 API key 等环境变量，这些值不写进服务文件，读取失败时用服务文件里的 PATH。改了这些环境变量后，重启服务生效。macOS 没有代理变量时，Agent CLI 另取[系统代理](#系统代理)。
- 安装后 `tenon daemon stop` 只提示管理方式，加 `--force` 才停止，下次登录会再启动。uninstall 停止服务并移除服务配置，保留日志和数据。
- macOS 的 install 和 uninstall 可加 `--next-login`，只改登录项文件，不影响正在运行的 daemon，下次登录时生效。桌面端的“开机自启”用的就是它。登录项启动时若已有 daemon 在运行，会正常退出，不会反复重试。
- `tenon daemon status` 返回 running、pid、version 和 busy。busy 由 daemon 判断，表示现在停止会打断工作：进行中或正在启动的轮次（含其他电脑借这台运行的）、处理中的修改请求，Claude 还在后台跑的命令和任务，以及插件用 `keepAlive` 报告的后台工作，例如终端面板里还在跑的命令。旧版 daemon 答不上来时按忙处理。
- `tenon daemon stop --if-idle` 由 daemon 在同一步里判断并停止。忙时不停，输出当前状态，装成服务时也能用。桌面端更换或退出时先用它，用户确认后才用 `--force`。

daemon 也可以用 Electron 自带的 Node 运行（`ELECTRON_RUN_AS_NODE=1`），桌面端安装包就是这样做的。daemon 启动后从自己的环境里去掉这个变量，只在再次启动自己和插件时带上，Agent 和用户命令看不到它。

## 局域网直连

在主机上执行以下命令。源码检出时用 `node dist/cli.js` 代替 `tenon`。先登记可信项目并确认主机有可用的 Runtime。

```sh
tenon daemon start --detach   # 仅在 daemon 尚未运行时执行
tenon lan enable              # 可加 --port 43127
tenon lan status
tenon pair --lan-only
tenon clients list
tenon clients revoke <clientId>
```

- `config.json` 默认值为 `"lan": { "enabled": false, "port": 43127 }`。运行时 `lan enable`、`lan disable` 和 `lan status` 经 socket 即时生效并返回实际状态。换端口先绑定再替换，端口占用或配置写失败保留原监听和配置。关闭会断开所有内网入站、使未使用的邀请失效，保留信任列表、本机 socket 和出站连接。
- daemon 未运行时，CLI 读写保存的配置。启动时若端口已被占用，daemon 记录错误并将监听设为关闭。可以用 `tenon lan enable --port <N>` 换端口重试。
- 启用后 WebSocket 监听所有网卡，只接受 Noise 加密通道，使用 `_tenon._tcp` 广播设备 ID、名称和公钥。仅在可信网络启用，允许客户端访问所选 TCP 端口。组播不可用时仍能用链接中的非内部 IPv4 地址连接。链接和推送的地址不含代理软件虚拟网卡的 `198.18.0.0/15`，其他 VPN 地址保留。
- `tenon pair --lan-only` 开启局域网接入，邀请只含私网地址。只有经本机私网监听、来源也为私网的连接能使用它。中继和公网连接不能消耗这份邀请。`tenon pair` 默认准备跨网接入，`tenon pair --configured` 只使用现有配置并返回原生链接。三者都输出含电脑显示名 `name`、`link` 和 UTC 到期时间的 JSON。只把链接通过可信途径交给配对人。链接有效期 5 分钟，限用一次，重新生成或重启会使旧链接失效。持有者配对后可以浏览目录、添加项目、聊天、运行工具、审批和修改命名设置。关联后还可发起委派，并能通过本机 Super Agent 间接使用它能连接的电脑。
- 首次启用监听、查询身份或发起配对时按需生成 X25519 私钥，保存在 `$TENON_HOME/keys/host.key`。目录权限 0700，密钥和 `$TENON_HOME/trusted-clients.json` 权限 0600。重连校验客户端 ID 和已保存的公钥，撤销立即断开该客户端所有连接。
- 已配对的用户客户端和其他电脑的 daemon 协商 `heartbeat` 后，daemon 用 `Pong` 回应 `Ping`，发送积压时不回。连续 60 秒没收到任何消息就关闭连接并释放订阅，日志记 `Heartbeat timed out`。本机 socket 和 MCP 不使用。规则见[协议说明](../protocol/docs/compatibility.md#心跳)。
- 同一受信设备使用新邀请重新配对时更新 `pairedAt`，本机邀请面板据此收起已使用的二维码和链接。免邀请重连不改配对时间。两者都不重置原有授权。
- 局域网监听同时覆盖本机可达的私网。Linux 的 `tailscale0` 或 macOS 上经本机 Tailscale 客户端 `ip -4` 确认且仍属于 `utun` 的地址，才随 `LanStatus` 和 `HostRoutes` 标明为 `tailscaleAddress`。识别失败不阻止原来的地址连接，地址与网段不参与身份验证。
- 已配对的用户客户端和其他电脑的 daemon 协商 `hostRoutes` 后，daemon 在连上时用 `HostRoutes` 发送当前的地址和 relay（含它的公网 IPv4），局域网或 relay 的设置、relay 的公网 IPv4 变化时立即再发，网卡地址每 30 秒检查一次，内容没变不发。没有这类连接时不检查。本机 socket 和 MCP 不使用。规则见[协议说明](../protocol/docs/connection.md#更新主机地址)。
- 仅本机用户通过 Unix socket 执行 `GetLanStatus`、`SetLanEnabled`、`GetRelayStatus`、`SetRelay`、`ExportRelayKey`、`CreatePairingOffer`、`ListTrustedClients` 和 `RevokeTrustedClient`。热开关要求 `lanControl`，relay 的两条命令要求 `relayControl`。协议内的到期和配对时间为 Unix 毫秒数。

## 远程接入与官方辅助直连

本机接入开关、邀请签发与设备撤销均在被连接的电脑端完成，局域网接入开关同时覆盖可达的 Tailscale 等私网，也保留自建中继支持。远程使用期间需保持电脑开机、联网、未休眠且 Tenon 后台持续运行。

「官方辅助直连」默认关闭，仅面向已配对且支持的手机和平板，开启后需先在线同步。官方服务会看到双方 IP，不转发聊天与文件，不保证直连成功，且需官方服务端启用该入口后才能使用。在命令行可通过以下子命令查看或切换开关。

```bash
tenon direct-assist status
tenon direct-assist enable
tenon direct-assist disable
```

开关写入本机配置里的 `directAssist`。每个已同步的配对在私有受信目录里单独保存路由密钥，撤销设备会同时移除它。切换开关不改局域网、自建 relay 或当前邀请。信令和 DataChannel 分别验证同一台设备的配对身份。关闭会取消在建的协商和已建立的辅助直连。

## 经 relay 连接

每台被连接电脑的 daemon 独立配置入站 [relay](../relay/README.md)。官方和自建共用同一套程序，默认域名为 `relay.tenon.fans`。用户主动开启后才登记，手机、平板、桌面和其他 daemon 都可以按邀请跨网接入。

```sh
tenon pair                                      # 首次准备官方中继，已有自建配置则沿用
tenon relay enable --auto                        # 优先使用本机密钥，没有时向该中继申请
tenon relay enable --ordinary                    # 仅基础中继，不申请完整密钥
tenon relay enable --url relay.example.com      # 自建普通中转
# 完整中继在运行后粘贴本实例签发的 32 字符密钥，终端不回显，也可以从管道输入。
tenon relay enable --url wss://relay.example.com --stdin
tenon relay enable --stdin                       # 也可粘贴自建中继一次性凭据或导出的备份
tenon relay backup ./relay-key.txt              # 私密写入新文件，已有文件不覆盖
tenon relay enable --stdin < ./relay-key.txt   # 换机导入，保留原来的共享额度
tenon relay status
tenon relay disable
```

- `tenon pair` 等待中继在线后签发 5 分钟单次邀请，HTTPS 链接可打开 App 或网页版。连接失败时可重试或用 `--lan-only`。仅本机使用不自动登记中继。旧版仅辅助直连开关不受影响。
- `--auto` 优先读取对应域名的密钥。中继不开放自动签发时使用基础中继，重新开放后可再次执行 `--auto` 领取。已有密钥失效或用尽时不另领。自建接入凭据格式为 `tenon-relay:claim:<中继地址>#<领取码>`，仅由本机后台服务向同域兑换，失败保留原配置。自动领取和兑换均禁止跟随重定向。
- 备份需通过本机运行中的 daemon 导出，不包含身份、路由密钥、配对或管理权限。导入备份可在后台未启动时保存，兑换一次性凭据需要后台在线。换机要单独进行设备配对。多人使用同一密钥会共享额度与停用状态。备份按密钥保管，不要发到聊天记录。
- `status` 显示配置和连接状态。新实例还会显示可用档位 `tier`、密钥状态 `keyStatus` 及可选剩余额度和周期结束时间，见[协议说明](../protocol/docs/v4.md#relay)。`enable` 不等连接完成。
- 不带参数的 `enable` 沿用已保存的配置。只给域名使用无密钥的普通中转，完整模式换域名须重新给密钥。daemon 未运行时保存到配置，下次启动生效。
- 裸域名默认用 `wss://` 和端口 443，可显式给出端口。本机回环地址允许 `ws://`。
- 设置保存在 `config.json` 的 `relay`。完整密钥和路由密钥保存在 `$TENON_HOME/keys`，文件权限为 0600。初始域名由 `relay-origin` 标明，沿用 `relay-token` 和 `relay-route.key`，其他域名另加地址摘要后缀。更换域名不会把旧密钥带给新服务器。密钥不进邀请、配置、日志和命令输出。不要复制不同 daemon 的身份文件，否则同一路由会互相取代。
- 控制连接断线后从约 1 秒开始重试，最长间隔 30 秒，限流时等 1 分钟。75 秒没收到 ping 视为断线。旧版单令牌验证失败会停下，新版完整密钥无效、停用或用尽额度时降为普通档，恢复资格后可重新使用完整中转。
- 关闭入站中继会断开经它的连接，不影响局域网或本机主动连接其他电脑。普通中转只同步侧栏、文字对话和必要控制消息，不传附件、图片或插件面板。工具输入按可展示文本保留，输出超过 1,024 个 Unicode 码点时取前后各 512。审批材料不全时带 `detailsOmitted` 标记，由用户决定要不要同意，也可以开启自动放行。
- 跨网邀请包含中继和路由。未开启局域网监听时，邀请中没有局域网地址。旧版客户端无法解析 HTTPS 入口时可先升级，或通过 `tenon pair --configured` 生成原生邀请。
- 日志记录 relay 的连接、断开、关闭码和被拒绝的 HTTP 状态。

### 电脑之间的连接

A 的 daemon 连接 B 时按 B 的路由拨号，同时连接 C 时按 C 的路由拨号，不依赖 A 的入站配置。实现在 `src/peers/dial.ts` 和 `src/peers/manager.ts`。

- **拨号** 先试 B 的已知地址，再用 B 的信令和 STUN 打洞。失败或超时后才允许通过 B 的中继转发业务。邀请只消费一次，后续通道需用相同身份重连。
- **换到直连** 中转过程中继续尝试直连地址。收到新地址时马上重试，成功后替换旧通道。`Peer connected` 日志以 `relay`、`webrtc` 和 `switched` 表示途径与切换。
- **换途径时的任务**：新请求走新连接，委派的订阅从已保存的位置接上。原连接等在途请求和它上面的远端 Run 结束后才关闭，请求不重发。远端 Run 绑定在打开它的连接上，所以会话关闭或换用别的 Runtime 之前一直走原途径。
- **真的断线**：在途的委派显示 `unknown`，连上后按原键核对，不自动重跑。进行中的远端 Run 会中断。
- **发现断线**：协商 `heartbeat` 后每 15 秒发 `Ping`，连续 45 秒没收到任何消息就断开重连。对方是旧版时只用 WebSocket ping，经 relay 时发现得较慢。
- **地址更新**：B 推送的地址和 relay 通过检查后立即存进 `peer-targets.json`，不断开正在用的连接。对方是旧版时由桌面端重新登记。
- relay 限流时等 1 分钟再连它，不支持协议版本时不再连，直到重新登记、直连成功或 daemon 重启。这期间照常试直连。

`test/relay.test.ts` 中对接真实 relay 的用例需要并排检出并构建 `../relay`，没有时自动跳过。

## WebRTC 直连

手机、平板、桌面和其他电脑的 daemon 都可用 `/signal` 在业务中转之前协商 WebRTC。配对首包可用一次性邀请，打开 DataChannel 后重新核对相同公钥。旧版用户连接仍可经加密通道发起升级。格式和分片见[协议说明](../protocol/docs/connection.md#webrtc-直连)。

- **地址会让对方看到**：协商内容含这台电脑的内网和公网地址，只经加密连接发给已配对的设备。日志只记直连的打开和关闭，不记协商内容和地址。
- STUN 用 relay 的 UDP 3478 端口，用来得知公网地址。relay 登记后会提供自己的公网 IPv4，daemon 优先用它，并经 `HostRoutes` 转告手机，没有时用 relay 的主机名。这个地址只放在内存里，不进配置、日志和配对链接，断线重连时保留，换 relay 或关闭 relay 时清掉。没开 relay 或 STUN 没有回应时只用本机地址，最多等 3 秒。不使用 TURN 和 ICE-TCP。
- 每个客户端同时只有一条在建的协商，新的取代旧的。30 秒没打开时释放，原业务连接提前断开也会释放经它发起的协商。官方信令在收到完整 answer 后即结束，不影响后续建连。打开后与其他连接一样握手、判断信任和心跳，原连接断开不影响它。撤销配对或关闭 daemon 时断开。
- 发送缓冲超过 256 KiB 时暂停，降到 64 KiB 继续。
- 原生库 `node-datachannel` 在第一次协商时才加载。加载失败时返回 `DirectChannelUnavailable`，其余功能不受影响。桌面端和 daemon 各自在进程退出时同步释放本进程的原生连接、通道和回调，包括还在协商的通道。许可证声明见 [NOTICE](NOTICE)。

电脑开着代理或 VPN 时：

- 默认路由被虚拟网卡接管（`utun`、`tun`、`wg` 等，或有 `198.18.0.0/15` 的网卡）时，只用物理网卡的 IPv4 地址打洞，否则数据会从代理出口发出。没被接管时使用全部网卡和 IPv6。
- 代理开了 Fake-IP，把 relay 域名解析到 `198.18.0.0/15` 时，STUN 用 relay 提供的公网 IPv4，不用改代理设置。
- 只有连旧版 relay，或 relay 拿不到自己的公网地址时，才会受 Fake-IP 影响：daemon 跳过 STUN，日志记 `STUN skipped`，只有手机能直接访问这台电脑的本机地址才能打通。这时先升级 relay，或按 [relay 的说明](../relay/README.md#stun)填写公网地址。也可以在代理软件里把 relay 域名加进 Fake-IP 排除列表（Clash 的 `fake-ip-filter`）。

`test/direct.test.ts` 用 `node-datachannel` 扮演手机。经真实 relay 的用例同样需要构建好的 `../relay`。

## 失败和原生重试

失败的 `TurnEnded` 和快照中的 `Turn` 保留 `reason` 与 `error.kind`。分类包括 `quota_exhausted`、`rate_limited`、`authentication_failed`、`model_not_found`、`overloaded`、`transport` 和 `other`。已知恢复时间才附 `error.retryAt`（Unix 毫秒）。Claude、Codex 和 Pi 的原生重试进度写入同一轮的 `notice`。daemon 不自动重发、不切换 Runtime。

## 手动检查和更新 CLI

`tenon runtime check-update "$RUNTIME_ID"` 只查版本。Claude、Codex、Pi 读取官方 npm 包的 latest，agy 读取官方发布目录，Grok 用 `update --check --json`。只有返回 `canUpdate: true` 时才建议直接更新。`manual` 表示按说明使用原安装方式。

`tenon runtime update "$RUNTIME_ID"` 显式调用原生更新，Pi 使用 `update self`，其余内置 CLI 使用 `update`。命令不接受程序或附加参数。同一安装同时只允许一次维护操作。无论成功或失败都重新探测共用该安装的账号，活跃会话继续使用原进程。失败原文优先取 stderr，其次为 stdout，超出 1 MiB 帧限制时报 `FrameTooLarge`。daemon 关闭时停止等待，已启动的安装进程继续运行，不自动重试。

## 更换上下文

Super Agent 会话可以保持不变，内部换成同一 Runtime 的全新原生会话。规则和返回值见 [protocol v4](../protocol/docs/v4.md#14-用量记录和更换上下文)。

```sh
tenon context status "$SESSION_ID"
tenon context refresh "$SESSION_ID"
tenon context settings --auto 65
```

占用超过阈值且缓存已过期时，在处理下一条用户消息前自动更换。阈值保存在 `config.json`，范围 50–100，100 为关闭。缓存过期按最后一次主线请求加保留时长算，没有报告保留时长的 harness 按 1 小时。正在回复、有待答审批或待授权的委派、原生子任务未结束时不换。派出的任务照常运行，更换期间到达的回执在更换后送进新的原生会话。

带过去的内容由 `src/core/context.ts` 直接拼接，不调用模型，总量不超过 16,000 token。中日韩文字按每字 1 token、ASCII 按每 4 个字符 1 token 估算。

| 顺序 | 内容 | 上限 |
| --- | --- | --- |
| 1 | 插件内容：自己的记忆，再是未完成任务及最新摘要 | 单个插件 4,000，合计 8,000 |
| 2 | 更早的用户原话，从新到旧放满为止 | 其余份额，至少约 4,500 |
| 3 | 最近几轮对话，最多 12 条，单条过长只留开头 | 3,000 |

插件失败或 5 秒内没有回复时跳过并注明。更早的内容用 `read_session` 按关键词搜索本会话，或用 `read_history` 翻页。整理后的内容随下一条消息发送，在此之前重启也不会丢。打不开新的原生会话时继续用旧的，原因写入时间线。

## 用量记录

```sh
tenon usage list --session "$SESSION_ID" --limit 20
tenon usage summary --by model --since "$SINCE_MS"
```

每次模型请求记一条，按会话保存在 `tenon.db`。每个会话（含其原生子 agent）最多 2,000 条，全库最多 100,000 条，超出时删除最早的。各 harness 只记自己给出的数据。查询时附上所属 Run 的原生会话 ID 和项目目录，便于和 harness 自己的记录对应。

| harness | 单次请求 | 模型 | 缓存读写 | 上下文占用 | 费用 | 缓存保留时长 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude | 有，子 agent 不含输出量 | 有 | 有 | 有，含类别 | 有 | 有 |
| Codex | 有 | 有 | 有 | 有 | 无 | 无 |
| Pi | 有 | 有 | 有 | 有 | 有 | 无 |
| agy | 有，由相邻累计值相减 | 无 | 有 | 有 | 无 | 无 |
| Grok | 只有整轮合计和请求次数 | 整轮只用一个模型时有 | 有 | 无，因此不自动更换上下文 | 无 | 无 |

Claude 从 `message_start` 的 `message.usage.cache_creation` 读取缓存写入量。有写入时，1 小时的写入量不少于 5 分钟的就记 3600 秒，否则记 300 秒。没有写入时沿用上次的保留时长。

## 额度

`tenon runtime quota "$RUNTIME_ID"` 请求手动刷新。Codex 通过 `account/rateLimits/read` 查询，agy 通过 `usage --json` 查询。模型调用时，Claude 的 `rate_limit_event` 和 Codex 的 `account/rateLimits/updated` 只更新本次报告的窗口。Pi 和 Grok 暂未获得原生额度信号。

Cursor 套餐查询只读取 Cursor CLI 的登录凭据（macOS 钥匙串，其他平台 `auth.json`），不续期、不写回。仅返回接口提供的总用量、Auto、API（第三方模型）百分比和重置时间。

Tenon 只在后台探测、版本和登录检查、额度查询、更新检查和独立命名时给支持的 CLI 传入禁用自动更新的环境变量。新建、续接和分叉的会话进程沿用 harness 原本的更新行为。

`Runtime.quota.windows` 中的比例表示已用份额，时间为 Unix 毫秒，只有原生提供的剩余值才带单位。额度随 `RuntimeUpdated` 整项推送，不进入会话日志，也不从 token 用量推算。查询期间到达的回报优先，查询失败保留上次快照，确认账号切换或退出登录后丢弃旧值。

## 系统代理

```sh
tenon proxy status
tenon proxy set --system off
```

在 macOS 上启动 Agent CLI 时（会话、续接、探测、登录检查、额度、命名和更新等），`src/runtime/discovery.ts` 的 `agentEnv` 按以下顺序决定代理：

1. 环境里已有 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`（不分大小写）中的任何一个，或 Claude 用户设置的 `env`、Pi 设置的 `httpProxy` 里写了代理，就以它为准，不读系统代理。
2. 开关打开时用 `scutil --proxy` 读取当前的系统代理，每次启动都重新读，约几毫秒。HTTP、HTTPS、SOCKS 分别写入 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`，大小写各一份。`NO_PROXY` 含 `localhost`、`127.0.0.1`、`::1` 和系统设置里的例外列表，`*.local` 写成 `.local`。
3. 开关关闭、系统代理没开、读取失败或超过 1 秒时，不加任何变量。

- 开关默认打开，存于 `config.json` 的 `proxy.system`，改动对之后启动的 CLI 生效。用户客户端协商 `proxySettings` 后可用 `GetProxySettings`、`SetProxySettings { system }` 读写，MCP 和 peer 不可用，其他系统上不提供。
- 不支持自动代理配置（PAC），这种情况要自己设置代理变量。只开了 SOCKS 时，能否生效取决于 CLI 是否支持 `ALL_PROXY`。
- 除了 Agent CLI，daemon 自己只有三处请求使用：首次下载 Claude Agent SDK、查询 CLI 最新版本、查询 Cursor 额度。中继、局域网、配对、直连、git、终端面板和插件不使用。远程执行时每台电脑用自己的代理，不互相传递。
- 地址可能含账号密码，不写日志，不进协议、错误信息和数据库。

daemon 的三处请求都经过 `src/runtime/proxy.ts` 的 `proxyFetch`，每次请求重新取代理：

- 来源和上面的顺序相同，只是不看 Claude、Pi 自己的设置。关掉开关只影响系统代理，环境变量照常使用。先取 `HTTPS_PROXY`，没有时取 `ALL_PROXY`，同名时小写优先，没写协议的按 `http://` 处理。
- `NO_PROXY` 支持 `*` 和按域名后缀匹配，`cursor.sh`、`.cursor.sh`、`*.cursor.sh` 效果相同。
- 只支持 HTTP 和 HTTPS 代理，支持账号密码。请求走 CONNECT 隧道，证书照常校验，代理只看得到主机名，看不到 Cursor 令牌。
- 只有 SOCKS、只有 `HTTP_PROXY`、地址写错或没有代理时，用 `fetch` 直连。代理连不上或拒绝时请求失败，不改为直连。

## 原生会话与权限

启动 daemon 时登记 `claude`、`codex`、`agy`、`grok`、`cursor` 和 `pi`，账号 ID 为 `default`。本机 CLI 负责登录。模型和推理强度取自 Claude SDK 初始化目录、Codex `model/list`、ACP 会话配置或 Pi `get_available_models`。没有可用目录时 `models` 为空，仍可省略模型使用原生默认值。运行中的原生会话可以进一步收窄能力。

| 选择 | Claude Code | Codex 的 approvalPolicy / sandbox / approvalsReviewer |
| --- | --- | --- |
| 不指定 | 不传 `permissionMode` | 打开时使用本机设置，每轮沿用原生端确认的三项权限 |
| `approval-required` | `default` | `untrusted` / `read-only` / `user` |
| `auto-accept-edits` | `acceptEdits` | `on-request` / `workspace-write` / `user` |
| `auto` | `auto` | `on-request` / `workspace-write` / `auto_review` |
| `full-access` | `bypassPermissions` 并显式启用 `allowDangerouslySkipPermissions` | `never` / `danger-full-access` / `user` |
| `--plan` | `plan` 优先，保留显式权限选择 | `collaborationMode.mode = plan`，权限独立 |

### 请求计时

`UsageUpdated.request` 和 `ListUsageRequests` 中的 `durationMs` 包含等首段输出的 `firstTokenMs`。主线生成时间为两者之差，有输出且生成至少 500 毫秒时参与测速。首字等待单独取中位数。计时随请求存入 JSON，旧记录不补值。

`ListUsageRequests` 通过原生子会话的父卡片补充 `parentTurnId`，保留子轮自己的 `turnId`。指定单个会话并传 `overview: true` 时，电脑汇总本轮和保留的全部请求，只返回汇总数字和最多 12 次有计时的主线请求，不带项目路径。用量包含原生子 Agent，测速只看主线。

上下文大类、已知压缩阈值和预留随用量上报。桌面展开后通过 `GetSessionInjections.includeContext` 读取运行中会话的条目。Claude 复用 SDK 的 `summary`，不发额外计数请求。Codex 从当前线程的技能目录和 MCP 工具定义估算，按 UTF-8 字节数除以 4 向上取整，不读取技能正文，不计入上下文总量。MCP 调用方无权请求这些条目。

- Claude 原生子任务在路由建立后按消息 ID 统计已知输入，分块帧上未完成的输出计数不参与合计。主线用 `message_start` 的到达时间减去该帧的 `ttft_ms` 还原起点，首个内容块到达时记首段，`message_delta` 报用量时结束。`at` 仍取 `message_start`。
- Codex 从 `turn/start` 或所有工具和审批结束时开始，首个模型条目或输出增量记首段。首个工具或审批开始时结束，没有工具时用新的用量通知。
- Pi 用助手消息的 `timestamp`，缺失时用本次 `turn_start`。首个 `message_update` 记首段，助手的 `message_end` 结束。
- ACP 从 `session/prompt` 发出开始，逐次报告用量的宿主也从末个工具结束重新计时。首段取思考、正文或工具参数增量，结束取本次用量更新或明确只有一次调用的回复。合计多次不计时。

### Claude Code

- 用户批准 `ExitPlanMode` 时，先请 SDK 恢复原来的权限，确认后关闭当前会话的计划开关。单独开计划时记住进入计划前的权限，重启续接也保留该选择。本轮 `TurnStarted` 保留提交时的配置，可用 `GetSnapshot` 查看退出后的 `Session.config`。拒绝退出则保持计划模式。计划正文来自 `input.plan`，单独显示在 `plan` 条目里。批准计划不附带额外编辑授权。
- 模型探测结束时关闭输入，允许 CLI 完成凭据保存后自行退出。输入 token 数包含 `input_tokens`、`cache_read_input_tokens` 和 `cache_creation_input_tokens`。
- `@anthropic-ai/claude-agent-sdk` 仅作开发依赖，公开安装包不含 SDK 和它附带的 Claude Code 平台包。首次探测或使用 Claude 时优先从开发环境的 `node_modules` 加载，再读 `$TENON_HOME/claude-agent-sdk/<版本>/sdk.mjs`。没有缓存且检测到 `claude` 时才从 npm registry 下载固定版本。并发请求共用一次下载，按锁文件对应的 SHA-512 校验后用系统 `/usr/bin/tar` 提取独立的 `sdk.mjs`，同目录原子改名，新版加载成功后清理旧版。下载或校验失败的原因见 Claude 的 `discoveryError`，手动刷新 Runtime 可重试。升级时同步修改 `src/runtime/claude/sdk.ts` 的版本和校验值，并复核入口是否新增外部运行依赖。
- 基于 Agent SDK 0.3.353，使用项目目录、原生 `claude_code` 提示和 `user`、`project`、`local` 设置。已有规则和钩子会生效。重启按原 UUID 和项目查找历史。未发过消息的会话可能尚未留下记录。进入完全放开时，按需用同一个原生 ID 重新打开进程。进程内的临时授权由 Claude 管理。
- 以消息和块索引关联流式正文与可展示思考。忽略签名和遮蔽块。`TodoWrite` 更新同一计划，`structuredPatch` 生成分段 diff，`compact_boundary` 提供压缩计数。`canUseTool` 只交付当前请求允许的授权范围。Write、Edit、MultiEdit 审批前读取会话工作目录里的现有文件算出 diff，只读不超过 1 MiB 的普通文本文件，符号链接按实际位置判断。目录外、读不到或内容对不上时不给 diff，题面照旧显示原始输入。`AskUserQuestion` 按题面汇总选择和补充文字，工具结果不再复制答案。
- 引导等待原生用户消息 UUID 确认。成功的 `result` 即使报 `queued_turn_count: 0`，仍可能紧接着发来插话的 `started`。还有未确认的插话时最多等 5 秒，确认后在同一轮收完后续回复。超时报 `SteerUnconfirmed`，不重发，不复用可能迟到的输出流。中断同时请求撤回排队输入，依赖 CLI 支持 `interrupt_cancel_queued_v1`。升级 SDK 时复核 `interrupt({ cancelQueued: true })` 和 `command_lifecycle`。原生 `result.usage` 分段去重累计，上下文从 `getContextUsage({detail: "summary"})` 获取，窗口上限也可取自单模型 `modelUsage`。

### Codex

- 每次 `turn/start` 都显式发送 `approvalPolicy`、`approvalsReviewer` 和 `sandboxPolicy`。更新配置失败时废弃当前连接，下次提交前重新打开并核对权限。取消时按原生轮次跟踪命令，调用 `thread/backgroundTerminals/terminate` 定向结束仍可能运行的进程，限时等待，不清理整个线程。
- 只对 `model/list` 声明了 `serviceTiers` 的模型提供 `serviceTier` 选项。省略选项沿用本机速度。显式选择时每轮用 `serviceTierForTurn` 传递，`default` 表示标准速度。Fast、Flex 的可用性和 ID 以模型目录为准，例如支持 Fast 的模型可用 `--model "$MODEL_ID" --option serviceTier=priority`。快速档可能增加用量。
- 按 `codex-cli 0.177.4` 的 `codex app-server generate-ts --experimental` 绑定实现。每个原生会话独占一个 `codex app-server --stdio` 进程。本机会话通过启动参数停用依赖 Codex App 渲染的 `visualize@openai-bundled`，不改用户配置。0.179.0 的线程只能由一个进程写入，取消订阅不释放，进程退出才释放，所以续接同一线程前先等旧进程退出，否则报 `already has an active writer`。续接失败时会话保留，下一条消息重新续接。账号路由和权限、模式查询并行，整次探测限时 12 秒。探测环境与会话环境相同时，就绪进程最多空闲保留 30 秒供下一个会话使用。刷新始终重新探测，不打断现有线程。
- macOS 上的 0.177.4 会同步注册技能目录监听。daemon 先以空环境列表建线程，再用项目目录选回默认环境。回读确认线程 ID 和工作目录后才接受输入。该版本新建的线程可能要重新打开才能发现中途新增的技能。
- 该版本的 `thread/resume` 不能延后选择环境。续接 30 秒未返回时，daemon 用 `thread/loaded/list` 在 2 秒内核对进度。仅当目标线程已载入才继续等同一回执，最多再等 30 秒。不重复续接，仍须核对原生 ID 和权限后才发送输入。
- 启动和续接核对实际权限，切换用 `thread/settings/update`。清空显式配置时，必要时打开无输入的临时线程读取同项目默认值。最后一个会话关闭时退出进程。
- `turn/steer` 的成功响应仅表示受理。收到同线程、同轮次、相同 `userMessage.clientId` 才确认送达。RPC 成功后最多再等 30 秒回显，超时不打断原轮，不重发，也不补记迟到的回显。等待期间排队的其他回执继续投递。轮次先结束时仍等 RPC 响应。明确未提交时返回 `TurnNotActive` 或 `SessionBusy`，可以转为排队。内部错误、未知错误或成功后缺少回显时返回 `SteerUnconfirmed`，避免重复提交。
- 阻塞问题逐题收集后一次回传 `item/tool/requestUserInput`，原生异步 `agentMessage.questions` 的选择和自填文字通过当前轮次的 `turn/steer` 回传。`humanCommand` 只提供一次性决定。
- 同一思考只取一份原生来源。命令终稿可修正累计输出。文件级变更优先于整轮 diff。`turn/plan/updated` 和计划正文独立显示。`thread/tokenUsage/updated` 的 `total` 提供累计计数，`last.totalTokens` 和 `modelContextWindow` 描述当前窗口。
- Codex 每次新用量结束当前计时，连续请求从上一条新用量接续。遇到工具或审批，在开始时截断计时，最后一个结束后重新开始；迟到的用量只取走截断时的记录。输出前收到异步回答，首字延迟从送达回显算起。

### ACP、Antigravity、Grok 和 Cursor

`createAcpDriver({ harness, command, args })` 为每个会话在项目目录启动独立进程。`initialize` 协商 ACP v1，stdio 传输用 LF 分隔的 JSON-RPC 2.0。除有专用目录接口的驱动外，优先用 `session/options` 获取配置，缺少该能力时在临时目录打开一个无输入会话。读取 `configOptions` 的模型、推理和速度选项，保留旧版 `models`、`modes` 的设置接口。续接按协商选择 `session/resume` 或 `session/load`，不重复写入历史。取消发送 `session/cancel`。客户端不提供文件和终端执行能力，按需传入会话级 MCP。

Cursor 用 PATH 中的 `cursor-agent --trust acp`，在用户已添加的项目和 worktree 里信任工作目录，因此采用该目录的 Cursor 项目配置。握手传入 `clientCapabilities._meta.parameterizedModelPicker`，直接请求 `cursor/list_available_models`，不建探测会话、不切换模型。按模型列出原生 `reasoning_effort`、`fast`，显式切换模型可能改变 CLI 偏好。

Cursor 只把 `plan` 对应到计划模式，保留原生权限，不把 `agent` 或 `ask` 当作权限档位。审批按原生选项交给用户。新建和 `session/load` 续聊均可传本轮的 Tenon MCP 服务，不自动放行工具。未声明用量报告和 CLI 更新能力。

| Tenon 选择 | agy acp | grok agent stdio |
| --- | --- | --- |
| 省略 | 不设置权限 | 不发送权限通知 |
| `approval-required` | `default` | `default`，两个权限位均关闭 |
| `auto-accept-edits` | `accept-edits` 或 `acceptEdits` | 1.0.116 未提供 |
| `auto` | `auto`，自动放行编辑和安全命令，高风险操作仍可能询问 | `auto_mode=true`、`yolo_mode=false` |
| `full-access` | 启动时传 `--dangerously-skip-permissions`，切换时用原 ID 重开 | `auto_mode=false`、`yolo_mode=true` |
| `--plan` | 原生 `plan`，优先于完全放开 | `session/set_mode` 选 `plan`，两个权限位均关闭 |

agy 1.6.0 实测 `initialize` 只声明 `_meta.antigravity.autoReview` 等能力。登录后，`session/new` 的 `modes.availableModes` 和 `configOptions` 都列出 `default`、`accept-edits`、`auto`、`plan`。驱动用 `session/set_config_option` 发送 `configId=mode, value=auto` 并核对返回的 `currentValue`。只有旧版模式接口时用 `session/set_mode`，1.6.0 也实测收到 `current_mode_update=auto`。未提供该档位时返回 `UnsupportedCapability`。

1.6.0 和 1.6.1 均拒绝 `agy acp --mode auto`。1.6.0 把参数放到子命令前面仍以 `default` 打开会话。1.6.1 的认证失败样本只覆盖 `session/new` 返回 `Authentication required`，不能据此判断登录后的可选档位。

agy 从实测的 1.6.1 起支持同轮插话。并发 `session/prompt` 可能让旧请求先返回 `end_turn`，驱动等所有已接收请求结算后才结束该轮。插话必须匹配 ACP 用户回显，或当前会话原生记录中本轮新增的 `USER_INPUT / USER_EXPLICIT / DONE` 原文。等待审批或问答、插话送达前被拒时返回 `SessionBusy`。已送达的插话执行失败时，整轮按失败结算并保留原生错误分类。

Grok 1.0.116 在新建和续接时通过 `_meta.autoMode` 与 `_meta.yoloMode` 指定权限，用带 `sessionId` 的 `_x.ai/yolo_mode_changed` 通知切换两个权限位。`session/set_mode` 只切换 `plan` 和 `default`。通知没有独立回执，未指定权限且原生端未给出权限位时不猜测默认档位。两者均不在客户端模拟审批、引导、子会话或压缩。计划模式与结构化计划分开声明。

`session/update` 的回复和思考分开追加。按 `toolCallId` 合并工具更新，整文件 diff 计算变更行和分段，原生终端输出填入执行条目。只有终端引用时不在本机重跑命令。`plan` 替换步骤，`usage_update` 只描述当前窗口，原生 `session/prompt` 回执给出的用量按运行累计。未知更新只记类型名，轮次内写 `notice`，轮次外写日志。

`session/request_permission` 只回传用户选择对应的原生 `optionId`。`allow_once` 对应 `allowOnce`，`allow_always` 对应 `allowAlways`，原生明确限本会话时对应 `allowSession`。两种拒绝同时出现时 `deny` 选 `reject_once`，只提供 `reject_always` 时在题面注明记住拒绝。歧义授权不合并。`elicitation/create` 表单经 `question` 回传。

### Pi

使用 `pi --mode rpc`，每个会话一个进程。模型 ID 是 `provider/id`，`thinking` 可选值来自该模型的推理能力。通过 `set_model` 和 `set_thinking_level` 切换并用 `get_state` 复核。Pi 1.10 在整轮结束时记住 `get_entries.leafId`。分叉从独立进程沿当前分支核对边界，下一条是用户消息时以它的 ID 调用 `fork`，位于末尾时调用 `clone`。核对新 ID 和截止点，找不到精确边界时回放。续接用 `--session <id>`，不使用会自动新建缺失记录的 `--session-id`。

Pi 1.10.0 的工具按进程权限执行，只声明 `full-access`。`--approve` 仅控制项目资源信任。Tenon 不安装或加载审批扩展，用户已有扩展的原生 UI 表单作为问答处理。`steer` 的排队回执不代表送达，等待本轮匹配的用户消息。中断先 `clear_queue` 再 `abort`。原生 `message_end` 校正增量，`compaction_start/end` 投影压缩条目，`agent_settled` 结束普通轮次，避免重试时提前收尾。手动压缩以 `compact` RPC 的回执结束，期间的插话交回客户端排队。

Pi 1.11.0 在入队前明确拒绝扩展斜杠命令时，Tenon 返回 `SessionBusy`，桌面端可转为排队。输入处理器已消费的 `handled` 不自动重发，模型没收到这次插话，随附的引用也从当轮撤回。

### 只读子会话

agy 1.6.1 结合 ACP 的 `invoke_subagent`、当前轮次内的原生创建记录及子任务记录里的父 ID 关联任务。只读本地 `ANTIGRAVITY_HOME`（默认 `~/.gemini/antigravity-cli`）下对应会话的记录，不按工具输出的 URI 读文件。创建回执和管理消息不能当作子任务终稿。

Pi 1.10.0 在 `get_commands` 确认当前进程已加载 `npm:pi-subagents` 时声明子任务和只读子会话，实测扩展 0.90.0。扩展仅装在项目中时，以项目会话的确认结果为准，其他项目和全局目录不受影响。前台按 `runId` 和子任务序号关联，启动参数保留任务原文，结果取 `finalOutput` 或对应原生输出文件。管理命令和进度摘要不产生新卡片。

Claude 一轮结束后，驱动继续读取原生输出。`Session.background` 表示原生后台命令仍在运行，变化时推送 `SessionUpdated`，进程退出或 daemon 重启时清除。后台命令或任务有了结果，Claude 会自己接着回复，daemon 为它开新一轮，这一轮没有用户消息。续写刚开始时用户的消息已经发出，续写的内容并入用户那一轮，等到用户消息自己的结果才结束。远端 Run 暂不跟进续写，内容留到下一轮显示。

Pi 独立后台任务在父轮结束后继续观察。按原生父会话文件、工具调用 ID 和运行 ID 核对 `status.json`，终态后读取原文文件。父会话可先继续对话。原生记录缺失、来源不符或 daemon 关停中断观察时，卡片和子轮次标为失败，不重发任务或宣称已停止原生进程。

Claude 按 `parent_tool_use_id` 路由子会话明细。`tool_progress` 的父 ID 也可能指向 Bash 等普通工具，进度帧不参与路由。Codex 按子线程路由。父 `subagent` 的 `childSessionId` 指向只读会话。子会话保存 `parentSessionId`、`parentItemId`，独立订阅和取快照。可应答原生子任务正在等待的审批和提问，单独发送、引导、取消或交接会返回 `ReadOnlySession`。

创建子会话就插入父卡片，缺原文时标记 `taskPending`，工具数随调用更新。Codex 子轮结束时立即结算该卡，缺原文时回读原生历史。已结束的子线程再次开轮时另建一张卡和子会话，上一张保留结果。父轮先结束时，子线程之前没答完和之后才提出的异步提问都由原轮显示、投递并等待回显。等待子 Agent 的操作保留为单独的工具条目。Codex 通过 app-server 的 `thread/read` 查询子线程输入和父线程的 `spawnAgent.prompt`。密文、启动回执、通知摘要和父用户的输入均不能当作子任务原文。

原生任务成功且有终稿时，卡片、子轮次和子 Run 保留 `completed`。缺任务原文时卡片传 `task: ""`，用 `reason` 说明原因。缺终稿时标记失败。空任务无法分段传输超长终稿，此时仅卡片标记失败并提示查看子会话。启动时任务原文缺失或超出单帧时，子轮次的 `Turn.text` 存父条目引用，不伪造用户消息。

### 离线回放与真实验证

检查本机驱动依赖的握手字段时，先构建 daemon。脚本默认查找 PATH 中各内置驱动的命令，也可以只指定部分。使用当前环境提供的登录态，建议在隔离的原生配置目录运行。每个进程使用独立临时项目，脚本不发 prompt，不添加 MCP 服务，不调用模型。原生端可能需要联网或保留空会话记录。

```sh
pnpm build
node test/harness-checks.mjs
node test/harness-checks.mjs claude codex grok cursor pi
node test/harness-checks.mjs agy
```

Claude 读取 SDK 初始化结果，Codex 初始化后检查 `account/read` 并分页读取 `model/list`，agy 和 Grok 只发 ACP `initialize` 与 `session/new`，Cursor 只发 ACP `initialize` 与 `cursor/list_available_models`，Pi 只发 `get_state`。每行输出一个 JSON 对象。未安装时为 `skipped`，ACP 在探测时明确要求登录时只检查初始化字段并输出 `not-logged-in`，字段符合预期时为 `ok`，缺失或类型不符时为 `diff` 并列出路径，握手失败为 `error`。出现 `diff` 或 `error` 时退出码为 1。运行时也区分探测失败和正常的空列表，失败保留上次有效值并允许下次使用时重试。

`pnpm test` 不访问模型。`test/contract/replay.test.ts` 回放同级 `protocol/fixtures/events/` 和 `test/fixtures/<场景>/<provider>.ndjson`，校验条目顺序、终态、子会话、快照和使用量。首行 `transcript_start` 记录 provider、原生版本和场景。`emit_inbound` 与 `expect_outbound` 区分方向。录制保留适配器消费的帧，省略签名、环境信息、无关本机工具及输入 JSON 碎片，替换临时路径。

agy 1.6.0 回放覆盖多段正文、重启续接、本次允许和拒绝、待审批时取消、自动审批及权限和计划模式切换。带握手的录制用每次 `initialize` 标识新进程，同行的 `args` 校验启动参数。`session/prompt` 行可附 Tenon 的 `config` 来触发原生模式切换。两者都在 ACP 帧外。可单独运行 `pnpm exec vitest run test/contract/replay.test.ts -t agy`。

以下命令会使用当前账号额度并留下原生记录。只在 Mac mini 的隔离检出里手动执行。脚本使用临时项目与 `TENON_HOME`。冒烟测试验证真实流式回复、重启续接和一次受限文件操作的人工审批。录制脚本拒绝覆盖已有文件，新增场景需先定义录制输入并检查脱敏结果。

```sh
TENON_SMOKE_CLAUDE=1 node --test test/smoke/claude.mjs
TENON_SMOKE_CODEX=1 node test/smoke/codex.mjs
TENON_SMOKE=1 node test/smoke/stdio.mjs agy
TENON_SMOKE=1 node test/smoke/stdio.mjs grok
TENON_SMOKE=1 node test/smoke/stdio.mjs pi
# claude、codex、pi、agy、grok 逐个运行，可用 TENON_SMOKE_MODEL 指定模型
TENON_SMOKE=1 node test/smoke/attachments.mjs claude
# 在已隔离并配置登录态的 CLAUDE_CONFIG_DIR、CODEX_HOME 中执行
TENON_SMOKE_DELEGATION=1 node test/smoke/delegation.mjs
TENON_SMOKE_RESULT=1 node test/smoke/result-submission.mjs
TENON_SMOKE_CONTEXT=1 node test/smoke/context-refresh.mjs claude
TENON_SMOKE_CONTEXT=1 node test/smoke/context-refresh.mjs codex
node test/record/native.mjs codex plan-mode
```

`attachments.mjs` 发一张写有随机数字的图片和一个文本文件，支持引导时再在命令运行中插入第二张图片。读取附件不得触发审批。

`stdio.mjs` 通过真实 daemon 和 socket 核对首轮回复、重启续接与一次审批，Pi 改查命令输出。显式加 `TENON_RECORD=1` 才录制，写入前先脱敏并拒绝覆盖。未登录时只保留原生认证失败响应，不录制登录过程。

## 客户端约定

1. 本机使用 UTF-8 NDJSON，一行一条 protocol Message。远端先完成 Noise 握手，每条 WebSocket 二进制消息承载一帧密文，解密后为一条 UTF-8 JSON 消息。明文最多 1 MiB。先发 Hello，收到 Welcome 并核对版本后才发送请求。收到 Reject 则结束连接。`Welcome.daemon` 带 daemon 版本和安装方式：从 `$TENON_HOME/runtime/<版本>/Contents/Resources/daemon` 运行为 `app`，从 `$TENON_HOME/runtime/<版本>/daemon` 运行为 `standalone`，其他位置省略 `install`。它只供显示，配对和加密握手不携带。远端从 WebSocket 建立到 Hello 的超时为 10 秒。
2. Request 通过 requestId 对应 Response 或 Error。写命令使用全局唯一请求 ID。重试同一命令和 ID 取回原结果，复用 ID 改参数会报错。Cancel 取消在途请求，已提交的轮次用 CancelTurn 中断。断开客户端不终止后台轮次。
   插话交给原生端后，断线或撤回请求不会取消送达确认。同 ID 重试共用这次执行，确认后按原 turnId 写入用户消息和成功回执。无法确认送达时返回 `SteerUnconfirmed`，客户端不得自动改发新轮次。该错误只在当前 daemon 进程内去重，重启后只能恢复已写入的成功回执。
3. Subscribe 带 sessionId 和已消费的 cursor，0 从头读。拿到 Subscribed.streamId 后发送 Credit。初始额度为 0，每条 StreamData 扣 1，StreamEnd 不扣。先监听提交再读取水位 H，回放 (cursor, H] 后推送大于 H 的新事件。客户端按会话保存处理完的 seq。Unsubscribe 结束流。
4. 待推超过 5000 条且快照能放入一帧时，下一份额度用于 `SnapshotRequired`，随后 `StreamEnd`。应用 `GetSnapshot` 后从 `cursor` 重订。CLI 此时打印一行完整的 `Snapshot` 再继续输出事件。不要用提示的 `seq` 推进 cursor。快照超限时按原 cursor 和额度分批回放，提示后才超限也一样。协商了 `snapshotPaging` 的连接总会收到提示，须带 `limit` 重取。MCP 连接始终逐条回放，不发 `SnapshotRequired`。
5. 快照 `items` 按首次出现排序，含委派的最新卡片和交接条目。`entities` 包含会话、运行和轮次状态，`usage` 为最新用量。`ItemAdded` 首次插入，`ItemUpdated` 原位置整条替换，`ItemDelta` 用协议包的 `applyItemDelta` 追加。超长正文、命令输出、子任务原文和委派回执按编码字节拆分，末段可带 `endStatus` 和执行退出码。超长 diff 展示用 `truncated` 标记。单次回读大快照时用 `Subscribed.highWater` 判断何时退订。
6. 请求撤回、中断、重启使待答条目 `expired`。不同请求 ID 不能重复回答。密文重试只核对会话和题目 ID，不保存可供比较的答案或摘要。只信任本机私有 socket 和已配对客户端，无法识别是否由真人操作。

## 接入 Runtime

实现 [RuntimeDriver 和 RuntimeSession](src/runtime/driver.ts)，通过 `startDaemon({ drivers: [...] })` 注册。注册表按主机、harness、accountId 生成稳定 ID。启动和 resume 返回非空 `nativeSessionId`，续接不能替换它。

- `discover(signal)` 读取初始模型和能力。探测由同一 Runtime 的调用方共享，daemon 关闭时按信号释放探测进程。`configure` 在新一轮提交前应用配置。`sendTurn` 交付条目、增量、用量和原生子会话的开始与结束信号，最后恰好一个 `TurnEnded`。内核负责分配条目、运行、会话、轮次和序号。
- `listCommands(cwd, signal)` 可选，列出消息开头能用的原生命令。只列非终端环境里真正能执行的，不能触发模型调用，也不能留下原生会话。做不到时改在 `RuntimeSession.nativeCommands` 给出本会话收到的清单。
- 审批和问答用 `requestPermission`、`askQuestion`，同时传递真实工具和子会话路由。引导在原生端确认送达后返回。取消、关闭会中止交互回调。
- 参照 [FakeRuntime 示例](test/contract/fake.test.ts) 为驱动提供独立场景，运行 `pnpm test test/contract`。参考实现和许可证见 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
