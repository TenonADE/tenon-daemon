# tenon-daemon

每台主机一个常驻服务，负责会话、原生运行、轮次、人工审批和事件同步。本机 CLI 和桌面端共用 Unix socket。局域网加密连接默认关闭。生产入口按本机环境注册 Runtime，测试通过参数传入 `FakeRuntime`，它不会编进 `dist`。服务不注入工具或提示，也不改外部 harness 配置。

## 开发与验证

使用 Node 24、pnpm 和 macOS。按 Tenon 的双机约定在 Mac mini 编辑，编译、测试和运行都在 MacBook 完成。在验证机上将 protocol 和 daemon 并排检出，先构建协议包。

```sh
cd protocol
pnpm install && pnpm build
cd ../daemon
pnpm install
pnpm lint
pnpm test
pnpm typecheck
pnpm build
```

本仓库使用 `"@tenonade/protocol": "link:../protocol/ts"`。已在 MacBook 用 Node 24、pnpm 12 实测模块导入和 TypeScript 类型解析。协议包的 exports 指向构建产物，改过协议后也要在 protocol 根目录重新构建。线上类型和解码都由这个包提供。版本协商、结果配对和兼容规则见同级 protocol 的 `docs/compatibility.md`。

| 路径 | 内容 |
| --- | --- |
| `src/storage/` | SQLite 迁移、事件、实体投影、待回复记录和幂等回执 |
| `src/runtime/driver.ts` | 适配器接口和流式事件类型 |
| `src/runtime/registry.ts` | 设备、harness、账号注册与能力检查 |
| `src/runtime/claude/` | Claude Agent SDK 会话、事件映射和人工交互 |
| `src/runtime/codex/` | 共享的 Codex app-server、stdio RPC 和 thread 事件映射 |
| `src/core/` | Session、Run、Turn 生命周期和人工回复 |
| `src/api/` | Unix socket、局域网加密通道、配对、连接路由、订阅和协议客户端 |
| `src/cli.ts`、`src/cli/` | Commander 入口、进程管理和业务命令 |
| `test/contract/` | 各驱动共用的 Vitest 契约和 FakeRuntime 的接入示例 |
| `test/e2e.test.ts` | 临时数据目录、真实 socket、CLI、断线补推和重启测试 |

## 运行与配置

`TENON_HOME` 默认为 `~/.tenon`。用 `tenon project add <path>` 登记已有目录，`tenon project list` 列出项目。两个命令直接读写 Tenon 的 `config.json`，无需先启动 daemon。相对路径会转为绝对路径，重复登记返回原项目。每次 `ListProjects`、新建或续接会话都会重新读取配置，已打开的桌面端可刷新查看。

省略配置时项目列表为空。手写配置时使用绝对路径，简写成字符串时路径本身就是项目 ID。

```json
{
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
node dist/cli.js daemon start
# 后台运行时改用下面的启动命令，等 socket 就绪才返回
node dist/cli.js daemon start --detach
node dist/cli.js daemon status
node dist/cli.js session list
node dist/cli.js session create --project /Users/me/Developer/demo --runtime "$RUNTIME_ID"
node dist/cli.js send "$SESSION_ID" "hello"
node dist/cli.js watch "$SESSION_ID" --cursor 0
node dist/cli.js approve "$APPROVAL_ID" allow
node dist/cli.js approve "$APPROVAL_ID" deny
node dist/cli.js daemon stop
```

创建会话需要已登记的 projectId 和 `ListRuntimes` 中的 runtimeId。安装适配器前可通过 `pnpm test test/e2e.test.ts` 验证完整流程。CLI 输出 JSON，watch 每行一个事件。审批 ID 由内核生成，格式为 `<sessionId>:<uuid>`，CLI 从中取 sessionId 并发送 `DecideApproval`。v1 没有停止进程的命令，stop 先握手，再读取私有目录中的 `daemon.pid` 发 SIGTERM。

- `run/` 权限 0700，`run/daemon.sock` 权限 0600。同一目录只能有一个监听者。macOS 上完整 socket 路径不得超过 103 字节。
- `data/tenon.db` 使用 `node:sqlite`、WAL、`synchronous=NORMAL` 和 SQLite 自动检查点。迁移按 `user_version` 递增。写入、更新投影和记录回执共用同步事务，提交后通知客户端。
- 每个 Session 同时只有一个活动 Run，每个 Run 同时只有一轮。进程异常退出后，再次启动会把未结束的轮次和运行标为 failed，不自动重发。下一次 SendTurn 用已记录的原生 ID resume 并新建 Run。

## 局域网直连

在主机上执行以下命令。源码检出时用 `node dist/cli.js` 代替 `tenon`。先登记可信项目并确认主机有可用的 Runtime。

```sh
tenon lan enable              # 可加 --port 43127
tenon daemon stop
tenon daemon start --detach
tenon lan status
tenon pair
tenon clients list
tenon clients revoke <clientId>
```

- `config.json` 默认值为 `"lan": { "enabled": false, "port": 43127 }`。启用和关闭只改配置，`lan status` 读配置。执行 `tenon lan disable` 后同样需要重启 daemon。关闭监听保留信任列表。
- 启用后 WebSocket 监听所有网卡，只接受 Noise 加密通道，使用 `_tenon._tcp` 广播设备 ID、名称和公钥。仅在可信网络启用，允许客户端访问所选 TCP 端口。组播不可用时仍能用链接中的非内部 IPv4 地址连接。
- `tenon pair` 输出含 `link` 和 UTC 到期时间的 JSON。只把链接通过可信途径交给配对人。链接有效期 5 分钟，限用一次，重新生成或重启会使旧链接失效。持有者配对后可以在本机项目上聊天、运行工具和审批。
- 首次启用时生成 X25519 私钥，保存在 `$TENON_HOME/keys/host.key`。目录权限 0700，密钥和 `$TENON_HOME/trusted-clients.json` 权限 0600。重连校验客户端 ID 和已保存的公钥，撤销立即断开该客户端所有连接。
- 只有 Unix socket 可以执行 `GetLanStatus`、`CreatePairingOffer`、`ListTrustedClients` 和 `RevokeTrustedClient`。端口和实际启用状态以运行中的 `GetLanStatus` 为准。协议内的到期和配对时间为 Unix 毫秒数。

## Claude Code

启动 daemon 时在 PATH 中找到可执行的 `claude` 就注册 `claude` / `default`。认证由本机 Claude Code 处理，可沿用订阅登录或 API Key。SDK 以项目目录为工作目录，使用 Claude Code 原生提示和 `user`、`project`、`local` 设置。仅登记可信项目，已有规则和钩子会生效。Tenon 不读取凭据，不写 Claude 配置，不追加提示、工具或 MCP。

- 新会话绑定原生 UUID。重启后按原 ID 和项目查找 Claude 的历史，找不到时明确报错。尚未发过消息的空会话可能没有可续接的原生记录。
- 使用 `default` 权限模式。Claude 交给 `canUseTool` 的审批逐次交给用户，已有原生放行规则仍由 Claude 执行。`AskUserQuestion` 按题发送 `QuestionAsked`，客户端用 `AnswerQuestion` 回答，多选用逗号分隔的字符串。
- 引导等待原生用户消息 UUID 确认。中断时有排队引导会一并请求撤回，需要 CLI 支持 `interrupt_cancel_queued_v1`。SDK 0.3.353 的 `interrupt({ cancelQueued: true })` 和 `command_lifecycle` 尚未列入公开类型，升级时应复核。
- 用量取每次原生结果的 `usage.input_tokens` 和 `usage.output_tokens`，不累加历史用量。未开放会话级 MCP、内置工具禁用、远程执行或子会话。

`pnpm test` 用模拟 SDK 跑契约，不请求模型。仅在 MacBook 构建后单独执行真实冒烟，会消耗模型额度并留下 Claude 原生记录。脚本用临时 `TENON_HOME` 跑 CLI，检查流式回复、重启续接，以及批准指定临时文件的一次 Write。未登录时跳过。

```sh
TENON_SMOKE_CLAUDE=1 node --test test/smoke/claude.mjs
```

## Codex

启动 daemon 时在 PATH 中找到可执行的 `codex` 就注册 `codex` / `default`。认证由本机 Codex CLI 处理。首次打开时启动 `codex app-server --stdio`，同一 Runtime 的会话共享一个进程。关闭会话用 `thread/unsubscribe`，关闭最后一个会话后退出进程。原生记录留在 Codex 目录，续接失败直接报错。

- 按 `codex-cli 0.177.4` 的 `codex app-server generate-ts` 绑定实现。会话工作目录取项目路径，审批路由显式指定 `approvalsReviewer: "user"`，生产环境沿用本机的审批策略和沙箱设置。命令和补丁只回传单次允许或拒绝。普通提问逐题回答，v1 会明文记录回答，因此不接受标为 `isSecret` 的输入。
- `turn/steer` 等到同一轮的原生用户消息匹配 `clientUserMessageId` 才算送达。用量取 `thread/tokenUsage/updated` 的累计输入和输出 token。工具输入和输出预览超过 128,000 个 UTF-16 码元时标记截断，以适应 v1 的帧上限。
- `pnpm test` 使用模拟进程，无需登录或访问模型。真实冒烟仅在 MacBook 上构建后运行 `TENON_SMOKE_CODEX=1 node test/smoke/codex.mjs`。它会使用当前账号发起两轮真实请求，中间重启 daemon 验证原生续接，未登录时跳过。临时项目使用只读沙箱和 `untrusted` 审批策略，测试只通过 CLI 批准该目录中的 `touch tenon-smoke-ok`。

## 客户端约定

1. 本机使用 UTF-8 NDJSON，一行一条 protocol Message。远端先完成 Noise 握手，每条 WebSocket 二进制消息承载一帧密文，解密后为一条 UTF-8 JSON 消息。明文最多 1 MiB。先发 Hello，收到 Welcome 并核对版本后才发送请求。收到 Reject 则结束连接。远端从 WebSocket 建立到 Hello 的超时为 10 秒。
2. Request 通过 requestId 对应 Response 或 Error。写命令使用全局唯一请求 ID。重试同一命令和 ID 取回原结果，复用 ID 改参数会报错。Cancel 取消在途请求，已提交的轮次用 CancelTurn 中断。断开客户端不终止后台轮次。
3. Subscribe 带 sessionId 和已消费的 cursor，0 从头读。拿到 Subscribed.streamId 后发送 Credit。初始额度为 0，每条 StreamData 扣 1，StreamEnd 不扣。先监听提交再读取水位 H，回放 (cursor, H] 后推送大于 H 的新事件。客户端按会话保存处理完的 seq。Unsubscribe 结束流。
4. 待推超过 5000 条且快照能放入一帧时，下一份额度用于发送 SnapshotRequired，随后 StreamEnd。用 GetSnapshot 获取实体、事件和同一水位的 cursor。快照省略已有 MessageFinal 的文本增量。应用快照后从该 cursor 重订，不能把提示事件的 seq 直接当成已消费进度。v1 没有快照分页，快照超限时服务端会按额度分批回放原日志。若收到提示后数据继续增长导致 GetSnapshot 返回 FrameTooLarge，从原 cursor 重订即可。
5. ApprovalRequested 和 QuestionAsked 只接受客户端的 DecideApproval 和 AnswerQuestion。相同请求 ID 重试幂等，换 ID 重复回答会被拒绝。取消和退出使待答项失效，不替人作决定。只信任本机私有 socket 和已配对的客户端，无法识别客户端是否由真人操作。

## 接入 Runtime

实现 [RuntimeDriver 和 RuntimeSession](src/runtime/driver.ts)，通过 `startDaemon({ drivers: [...] })` 注册。注册表按主机名、harness、accountId 生成稳定 ID。启动和 resume 接收会话、项目与本次操作的 AbortSignal，返回带非空 nativeSessionId 的会话。续接保持该 ID。

- sendTurn 返回异步事件流，驱动发 TextDelta、MessageFinal、ToolStarted、ToolFinished、UsageUpdated，末尾恰好一个 TurnEnded。进程意外退出要给出 failed 和 reason。内核分配 sessionId、turnId、runId 和 seq。
- 通过回调 requestPermission、askQuestion 等待用户输入。取消或关闭会中止回调。cancelTurn 在中断被接受后返回，流交付 cancelled 终态。steerTurn 在原生用户消息确认后返回，内核记录该输入。
- 能力以驱动与会话的交集为准。resume、steer、permissionRequest、usageReport 分别控制续接、引导、审批与用量。不支持时拒绝操作。v1 对启动、发言、取消和问答没有独立能力位。
- 复制 [FakeRuntime 接入示例](test/contract/fake.test.ts) 的调用形式，用 `runtimeContract(name, setup)` 为每个场景提供独立驱动、提示词、就绪通知、进程退出触发器及回复校验。先跑 `pnpm test test/contract`。直接检查驱动的事件顺序和唯一终态，审批与问答通过内核验证去重与实际回传。

参考实现和许可证见 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
