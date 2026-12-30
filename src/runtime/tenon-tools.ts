// 只有本次服务实际提供的工具才参与匹配。内置插件的来源由持有清单的电脑确认。
const direct = new Set(["ask_questions", "submit_topic", "submit_result", "propose_topics", "escalate",
  "list_projects", "list_runtimes", "get_delegation_tree", "read_history", "list_sessions", "read_session", "session_reference"]);
/** 用户没有要求协作先审批时才放行。 */
export const collaborationTools = ["delegate", "send_message", "cancel", "approve"];
const trustedPlugins = new Set(["memory_list", "memory_search", "publish_artifact", "list_artifacts", "read_artifact"]);
const plugins = new Set([...trustedPlugins, "memory_item", "task"]);

/** granted 是持有会话的电脑确认可以放行的内置插件工具和协作工具。 */
export function trustedTools(tools: { name: string }[], granted: string[] = []) {
  const names = tools.map(t => t.name).filter(name => direct.has(name) ||
    ((plugins.has(name) || collaborationTools.includes(name)) && granted.includes(name)));
  return names.length ? names : undefined;
}

/** 名称白名单只允许单一用途的工具。能核对参数的驱动才放行混合工具的读取。 */
export function allowsTenonCall(tools: string[] | undefined, name: string, args?: unknown) {
  if (!tools?.includes(name)) return false;
  if (direct.has(name) || collaborationTools.includes(name) || trustedPlugins.has(name)) return true;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (!("op" in args)) return false;
  return (name === "memory_item" && args.op === "read") || (name === "task" && args.op === "list");
}

export function allowedNames(tools?: string[]) {
  return tools?.filter(name => allowsTenonCall(tools, name));
}
