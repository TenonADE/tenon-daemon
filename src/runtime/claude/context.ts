// 分类按 SDK 的 summary 原样归属；详细名称只在用户展开时传给桌面。
import { homedir } from "node:os";
import { sep } from "node:path";
import type { SDKControlGetContextUsageResponse as Report } from "@anthropic-ai/claude-agent-sdk";
import type { ContextCategory, ContextDetails, ContextGroup } from "@tenonade/protocol";

const names: Partial<Record<NonNullable<Report["categories"][number]["id"]>, string>> = {
  system_prompt: "System prompt", system_tools: "System tools", mcp_tools: "MCP tools",
  mcp_instructions: "MCP server instructions", memory_files: "Memory files", skills: "Skills",
  custom_agents: "Custom agents", messages: "Messages",
};

export function contextSummary(report: Report) {
  const used: ContextCategory[] = [];
  let reserve = 0;
  for (const row of report.categories ?? []) {
    if (row.kind === "buffer") reserve += row.tokens;
    if (row.kind !== "used" || row.isDeferred || !row.name) continue;
    used.push({ name: row.id && names[row.id] || row.name, tokens: row.tokens });
  }
  const limit = report.rawMaxTokens || report.maxTokens;
  return {
    ...(limit > 0 && { contextLimitTokens: limit }),
    ...(report.totalTokens >= 0 && { contextUsedTokens: report.totalTokens }),
    ...(used.length && { context: used }),
    ...(reserve > 0 && { contextReserveTokens: reserve }),
    ...(report.isAutoCompactEnabled && report.autoCompactThreshold && report.autoCompactThreshold > 0 &&
      { contextAutoCompactTokens: report.autoCompactThreshold }),
  };
}

export function contextDetails(report: Report, cwd: string): ContextDetails {
  const categories: ContextGroup[] = [];
  const add = (name: string, entries?: ContextCategory[]) => {
    const items = entries?.filter(item => item.name && item.tokens > 0)
      .map(({ name, tokens }) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens);
    if (items?.length) categories.push({ name, items });
  };
  const home = homedir() + sep;
  add("Memory files", report.memoryFiles?.map(({ path, tokens }) => ({
    name: path.startsWith(cwd + sep) ? path.slice(cwd.length + 1) : path.startsWith(home) ? "~/" + path.slice(home.length) : path, tokens,
  })));
  add("Skills", report.skills?.skillFrontmatter);
  add("Custom agents", report.agents?.map(({ agentType, tokens }) => ({ name: agentType, tokens })));
  add("MCP tools", report.mcpTools?.filter(item => item.isLoaded !== false).map(({ name, serverName, tokens }) => ({
    name: name.startsWith("mcp__") ? name.replace(/^mcp__(.+?)__/, "$1 · ") : [serverName, name].filter(Boolean).join(" · "), tokens,
  })));
  add("MCP server instructions", report.mcpInstructions?.map(({ serverName, tokens }) => ({ name: serverName, tokens })));
  add("System tools", report.systemTools);
  add("System prompt", report.systemPromptSections);
  const messages = report.messageBreakdown;
  if (messages) add("Messages", [
    { name: "User messages", tokens: messages.userMessageTokens },
    { name: "Assistant messages", tokens: messages.assistantMessageTokens },
    { name: "Tool calls", tokens: messages.toolCallTokens },
    { name: "Tool results", tokens: messages.toolResultTokens },
    { name: "Attachments", tokens: messages.attachmentTokens },
    { name: "Redirected context", tokens: messages.redirectedContextTokens },
    { name: "Other", tokens: messages.unattributedTokens },
  ]);
  return { usedTokens: report.totalTokens, categories };
}
