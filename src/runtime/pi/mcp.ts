import type { OpenSession } from "../driver.js";

type Server = NonNullable<OpenSession["mcpServers"]>[string];

// 由 pi --extension 在当前 RPC 进程加载，不写入全局或项目 mcp.json。
export default function register(pi: {
  registerMcpServer(name: string, config: Server & { exposure: string }): void;
  on(event: "before_provider_request", handler: (event: { payload: any }) => void): void;
}) {
  const servers: Record<string, Server> = JSON.parse(process.env.TENON_PI_MCP_SERVERS!);
  delete process.env.TENON_PI_MCP_SERVERS;
  for (const [name, server] of Object.entries(servers)) {
    pi.registerMcpServer(name, { ...server, exposure: "deferred" });
  }
  // Pi 对自定义供应商不带 strict，OpenAI Responses 会按严格模式把可选参数都改成必填。
  pi.on("before_provider_request", ({ payload }) => {
    if (!Array.isArray(payload.tools)) return;
    for (const tool of payload.tools) {
      // 只有 Responses 格式的 name 和 parameters 在顶层。
      if (tool.type === "function" && tool.parameters && tool.name?.startsWith("mcp__tenon__")) tool.strict ??= false;
    }
  });
}
