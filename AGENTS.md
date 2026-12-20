# tenon-daemon

Tenon 在每台主机上运行一个常驻服务，负责管理会话、驱动本机 AI 工具执行轮次、处理审批和同步事件。

## 代码入口

- `src/cli.ts` 是 `tenon` 命令入口；`src/cli/daemon.ts` 组装驱动并调用 `src/api/server.ts` 的 `startDaemon`。
- `src/api/` 处理客户端连接和订阅，`src/mcp/` 提供 MCP 服务和工具。
- `src/core/` 管理会话、轮次和委派，`src/storage/` 负责 SQLite 持久化。
- `src/runtime/` 定义驱动接口，适配器位于 `claude/`、`codex/`、`acp/`、`pi/`。

## 依赖与验证

- 使用 Node.js 24 和 pnpm。将 `tenon-protocol` 仓库检出到与本仓库同级的 `protocol/`，本仓库通过 `link:../protocol/ts` 引用 `@tenonade/protocol`。
- 协议包导出的是构建产物。首次安装依赖或协议变更后，先在 `../protocol/` 构建协议包，再验证本仓库。
- 跨端类型只从 `protocol` 生成，不在本仓库手写重复定义。
- 改完代码至少运行 `pnpm lint`、`pnpm typecheck` 和 `pnpm test`；用 `pnpm build` 验证编译产物。
- `pnpm test` 使用 Vitest，不访问模型。驱动共用的契约测试在 `test/contract/`。
- 适配器回放入口是 `test/contract/replay.test.ts`，录制文件按 `test/fixtures/<场景>/<provider>.ndjson` 存放。

本仓库属于 Tenon，跨仓库规则和决策见上级目录的 `../AGENTS.md` 和 `../docs/decisions.md`。
