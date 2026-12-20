# M2 双机验收

从目标机 B 运行，来源机 A 通过 SSH 指定。默认 E01–E15 用 FakeRuntime，独立于 Vitest。E16 需显式传入 `--real`，会使用 B 已登录的 Claude（approval-required）、Codex（auto）各一轮，并校验 Pi 在协作档被拒绝。两机的主机名须不同。

## 准备

1. 两机都装 Node 24、Git、pnpm，使用同一版本的 daemon 和同级 protocol。分别在 protocol 运行 `pnpm install --frozen-lockfile && pnpm build`，在 daemon 运行以下命令。更新脚本后两机重新编译，也可将 B 的 `dist/e1` 复制到 A 的 daemon 目录。
   ```sh
   pnpm install --frozen-lockfile
   pnpm exec tsc -p test/cross-machine
   ```
2. E15 还需要 B 上的旧 v4 构建。在 `../old/` 下另取同级 protocol（`05ecd59`）和 daemon（`197a835`），依次在两仓里运行 `pnpm install --frozen-lockfile && pnpm build`。可用 `E1_OLD` 覆盖旧 daemon 仓库路径。
3. 用专用普通用户登录 A。B 的 OpenSSH 配置须启用 `ControlMaster auto`、独立的 `ControlPath` 和 `ControlPersist 10m`，允许远端 Unix socket 转发。先确认主机密钥及免交互登录。SSH 配置文件可由 `E1_SSH_CONFIG` 指定。A 的 daemon 目录默认是登录目录下的 `daemon`，Node 默认从 PATH 取。

## 在 B 的 daemon 仓库运行

```sh
export E1_A=e1-source                    # SSH 别名或 user@host
export E1_DIR=daemon                     # A 登录目录的相对路径或绝对路径
export E1_NODE=/home/test/node/bin/node  # A 的 Node 24
node dist/e1/test/cross-machine/run.js
node dist/e1/test/cross-machine/run.js --real
```

只补跑一个驱动时可用 `--real claude` 或 `--real codex`，仍会校验 Pi。每次独立配对。B 用当前目录的上级，A 用登录用户的家目录，各创建一个私有临时 TENON_HOME。两端只监听 127.0.0.1 随机端口，SSH -R 在 A 的临时目录下监听 Unix socket，测试进程禁用 Bonjour。控制命令走标准输入输出，真实委派数据走加密连接。只在 B 本机调用真实驱动，任务只读临时 Git 提交里的随机值。E13、E14 校验 daemon 的待办、隐私及游标，桌面交互见 desktop 的 e2e/peers.spec.ts。

按顺序打印 PASS 和证据。场景共享一次配对，失败即打印 FAIL 并非零退出。正常退出或断言失败时关闭进程、取消转发、清理临时目录。若控制机被强制终止，按日志中的路径和端口检查残留。专用 SSH 连接及临时系统账号由搭建环境的人在验收后关闭、删除。
