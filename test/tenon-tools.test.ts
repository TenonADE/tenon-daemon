import { expect, it } from "vitest";
import { definitions } from "../src/mcp/tools.js";
import { allowedNames, collaborationTools, trustedTools } from "../src/runtime/tenon-tools.js";

it("只免除本轮已授权的内置工具和官方插件白名单，第三方同名插件与混合操作不进名称白名单", () => {
  const all = definitions(true, true, true, true, true, true, true, true, true);
  const artifacts = ["publish_artifact", "list_artifacts", "read_artifact"];
  const builtin = [...artifacts, "memory_list", "memory_search", "memory_item", "task"];
  const registered = [...all, ...builtin.map(name => ({ name }))];
  const whitelist = ["list_runtimes", "list_sessions", "read_session", "get_delegation_tree", "escalate", "read_history",
    "session_reference", "list_projects", "submit_result", "propose_topics", "ask_questions", "submit_topic"];
  expect(new Set(allowedNames(trustedTools(registered)))).toEqual(new Set(whitelist));
  expect(new Set(allowedNames(trustedTools(registered, builtin)))).toEqual(new Set([...whitelist, ...artifacts, "memory_list", "memory_search", "task"]));
  expect(trustedTools([], builtin)).toBeUndefined();
  expect(trustedTools([{ name: "approve" }, { name: "memory_item" }])).toBeUndefined();
  // 用户没有要求协作先审批时，派活和发消息也不问，但只限本次注册过的工具。
  expect(new Set(allowedNames(trustedTools(registered, collaborationTools)))).toEqual(new Set([...whitelist, "delegate", "send_message", "cancel", "approve"]));
  expect(trustedTools([{ name: "approve" }], collaborationTools)).toEqual(["approve"]);
});
