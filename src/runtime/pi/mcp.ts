import type { OpenSession } from "../driver.js";

type Server = NonNullable<OpenSession["mcpServers"]>[string];

// 由 pi --extension 在当前 RPC 进程加载，不写入全局或项目 mcp.json。
export default function register(pi: { registerMcpServer(name: string, config: Server & { exposure: string }): void }) {
  const servers: Record<string, Server> = JSON.parse(process.env.TENON_PI_MCP_SERVERS!);
  delete process.env.TENON_PI_MCP_SERVERS;
  for (const [name, server] of Object.entries(servers)) {
    pi.registerMcpServer(name, { ...server, exposure: "deferred" });
  }
}
