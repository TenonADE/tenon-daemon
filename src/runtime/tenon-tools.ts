// 只有本次服务实际提供的工具才参与匹配。内置插件的来源由持有清单的电脑确认。
const direct = new Set(["ask_questions", "submit_topic", "submit_result", "propose_topics", "escalate",
  "list_projects", "list_runtimes", "get_delegation_tree", "read_history", "list_sessions", "read_session"]);
const plugins = new Set(["memory_list", "memory_search", "memory_item", "task"]);

export function trustedTools(tools: { name: string }[], builtinPluginTools?: string[]) {
  const names = tools.map(t => t.name).filter(name => direct.has(name) || name === "session_reference" ||
    (plugins.has(name) && builtinPluginTools?.includes(name)));
  return names.length ? names : undefined;
}

/** 名称白名单只允许单一用途的工具。能核对参数的驱动才放行混合工具的读取。 */
export function allowsTenonCall(tools: string[] | undefined, name: string, args?: unknown) {
  if (!tools?.includes(name)) return false;
  if (direct.has(name) || name === "memory_list" || name === "memory_search") return true;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (name === "session_reference") return "sessionId" in args && !("text" in args);
  if (!("op" in args)) return false;
  return (name === "memory_item" && args.op === "read") || (name === "task" && args.op === "list");
}

export function allowedNames(tools?: string[]) {
  return tools?.filter(name => allowsTenonCall(tools, name));
}
