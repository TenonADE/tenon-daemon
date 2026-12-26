import { expect, it } from "vitest";
import { definitions } from "../src/mcp/tools.js";
import { allowedNames, trustedTools } from "../src/runtime/tenon-tools.js";

it("只免除本轮已授权的内置工具和官方插件查询，第三方同名插件与混合操作不进名称白名单", () => {
  const all = definitions(true, true, true, true, true, true, true, true, true);
  const builtin = ["memory_list", "memory_search", "memory_item", "task"];
  const registered = [...all, ...builtin.map(name => ({ name }))];
  const whitelist = ["list_runtimes", "list_sessions", "read_session", "get_delegation_tree", "escalate", "read_history",
    "list_projects", "submit_result", "propose_topics", "ask_questions", "submit_topic"];
  expect(new Set(allowedNames(trustedTools(registered)))).toEqual(new Set(whitelist));
  expect(new Set(allowedNames(trustedTools(registered, builtin)))).toEqual(new Set([...whitelist, "memory_list", "memory_search"]));
  expect(trustedTools([], builtin)).toBeUndefined();
  expect(trustedTools([{ name: "approve" }, { name: "memory_item" }], ["approve"])).toBeUndefined();
});
