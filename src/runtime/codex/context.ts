// 仅估算可用的技能目录和 MCP 定义，不读取技能正文，也不计入上下文总数。
import type { ContextCategory, ContextDetails, ContextGroup } from "@tenonade/protocol";
import type { AppServer } from "./rpc.js";
import { object, string } from "../stdio.js";

const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);

export async function definitions(server: Pick<AppServer, "request">, threadId: string, cwd: string, signal: AbortSignal): Promise<ContextDetails> {
  const catalog = async () => {
    const { data } = await server.request("skills/list", { cwds: [cwd], threadId }, 5000);
    const items: ContextCategory[] = [];
    if (!Array.isArray(data)) throw new Error("Skills unavailable");
    for (const group of data) {
      for (const skill of group.skills) {
        if (!skill.enabled || !string(skill.name)) continue;
        items.push({ name: skill.name, tokens: estimate([skill.name, skill.description, skill.path].join(" ")) });
      }
    }
    return { name: "skills", items };
  };
  const servers = async () => {
    const items: ContextCategory[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    let partial = false;
    do {
      signal.throwIfAborted();
      const page = await server.request("mcpServerStatus/list", { threadId, cursor, detail: "toolsAndAuthOnly" }, 5000);
      if (!Array.isArray(page.data)) throw new Error("MCP tools unavailable");
      for (const service of page.data) {
        if (service.runtimeStatus === "disabled") continue;
        if (!service.name || !service.tools || service.toolsError) {
          partial = true;
          continue;
        }
        let tokens = 0;
        for (const [name, tool] of Object.entries(service.tools)) {
          const { description, inputSchema } = object(tool);
          if (!inputSchema) { partial = true; continue; }
          tokens += estimate(JSON.stringify({ name, description, inputSchema }));
        }
        if (tokens) items.push({ name: service.name, tokens });
      }
      cursor = string(page.nextCursor);
      if (cursor && seen.has(cursor)) { partial = true; break; }
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { name: "mcp", items, partial };
  };
  const groups: ContextGroup[] = [];
  for (const result of await Promise.allSettled([catalog(), servers()])) {
    if (result.status !== "fulfilled") continue;
    const group = result.value;
    group.items.sort((a, b) => b.tokens - a.tokens);
    groups.push(group);
  }
  return { definitions: groups };
}
