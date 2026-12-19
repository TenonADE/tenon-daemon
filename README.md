# daemon

每台机器一个的常驻服务：会话与事件日志（SQLite）、Runtime 适配（Claude、Codex、Pi、agy、Grok、通用 ACP）、ExecBackend、设备连接、插件宿主。CLI（`tenon`）和 MCP 入口也在这里。

TypeScript + Node。设计见 [https://github.com/DomenCai/tenon/blob/main/docs/architecture.md](https://github.com/DomenCai/tenon/blob/main/docs/architecture.md)。
