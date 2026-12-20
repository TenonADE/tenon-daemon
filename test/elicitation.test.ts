import { expect, it, vi } from "vitest";
import type { TurnCallbacks } from "../src/runtime/driver.js";
import { elicit } from "../src/runtime/elicitation.js";
import { tool } from "../src/runtime/items.js";

function fixture() {
  const signal = new AbortController().signal;
  const askQuestion = vi.fn<TurnCallbacks["askQuestion"]>();
  const requestPermission = vi.fn<TurnCallbacks["requestPermission"]>();
  const unsupportedElicitation = vi.fn();
  const callbacks = { signal, requestPermission, askQuestion, unsupportedElicitation };
  const issue = (params: object) => elicit({ serverName: "server", message: "confirm", ...params },
    tool("tool", "other", "MCP", null), callbacks, signal);
  return { ...callbacks, issue };
}

it.each(["file:///tmp/x", "javascript:alert(1)", "https://user:pw@example.org/", "http://", "https://x.test/?ticket=auth",
  "https://x.test/?access_token=secret", "https://x.test/#code=secret", "https://x.test:99999/"])("拒绝不安全 URL %s", async url => {
  const f = fixture();
  expect(await f.issue({ mode: "url", url })).toEqual({ action: "decline" });
  expect(f.askQuestion).not.toHaveBeenCalled();
  expect(f.requestPermission).not.toHaveBeenCalled();
  expect(f.unsupportedElicitation).toHaveBeenCalledOnce();
});

it("空表单等人提交，原生 decline 和 cancel 只带动作", async () => {
  const f = fixture();
  const params = { requestedSchema: { type: "object", properties: {} } };
  f.askQuestion.mockResolvedValueOnce({ selected: ["accept"], text: "", mcpContent: {} });
  expect(await f.issue(params)).toEqual({ action: "accept", content: {} });
  for (const action of ["decline", "cancel"]) {
    f.askQuestion.mockResolvedValueOnce({ selected: [action], text: "" });
    expect(await f.issue(params)).toEqual({ action });
  }
  expect(f.requestPermission).not.toHaveBeenCalled();
});

it("用原生值映射选择项 ID，重复标签不会改变答案或吞掉零", async () => {
  const f = fixture();
  f.askQuestion.mockResolvedValueOnce({ selected: ["accept"], text: "", mcpContent: { option: "option:1" } });
  const result = await f.issue({ requestedSchema: { type: "object", required: ["option"],
    properties: { option: { type: "integer", enum: [42, 0], enumNames: ["same", "same"] } } } });
  expect(result).toEqual({ action: "accept", content: { option: 0 } });
});

it.each([undefined, "  ", "private-value", "选项 private-value"])("敏感枚举缺少安全标签时拒绝整个表单，包括可选字段 %j", async title => {
  const f = fixture();
  const requestedSchema = { type: "object", properties: {
    item: { type: "string", oneOf: [{ const: "private-value", title }] },
  } };
  expect(await f.issue({ secret: true, requestedSchema })).toEqual({ action: "decline" });
  expect(f.unsupportedElicitation).toHaveBeenCalledOnce();
  expect(f.askQuestion).not.toHaveBeenCalled();
});

it("请求标记的敏感多选只展示独立标签，按 ID 还原原生值", async () => {
  const f = fixture();
  f.askQuestion.mockResolvedValueOnce({ selected: ["accept"], text: "", mcpContent: { items: ["option:1", "option:0"] } });
  const result = await f.issue({ secret: true, requestedSchema: { type: "object", properties: {
    items: { type: "array", items: { anyOf: [{ const: "hidden-a", title: "A" }, { const: "hidden-b", title: "B" }] } },
  } } });
  expect(f.askQuestion.mock.calls[0]![0]).toMatchObject({ secret: true, elicitation: { fields: {
    items: { options: [{ id: "option:0", label: "A" }, { id: "option:1", label: "B" }] },
  } } });
  expect(result.content).toEqual({ items: ["hidden-b", "hidden-a"] });
});

it("枚举原生值仍须通过取值范围、Unicode 长度和格式校验", async () => {
  const f = fixture();
  f.askQuestion.mockResolvedValueOnce({ selected: ["accept"], text: "", mcpContent: { n: "option:1", word: "🦊", mail: "a@b.c" } });
  const result = await f.issue({ requestedSchema: { type: "object", required: ["n", "word", "mail"], properties: {
    n: { type: "integer", minimum: 0, maximum: 5, enum: [-1, 0, 6] },
    word: { type: "string", enum: ["", "🦊", "longer"], minLength: 1, maxLength: 1 },
    mail: { type: "string", format: "email", enum: ["invalid", "a@b.c"] },
  } } });
  const form = f.askQuestion.mock.calls[0]![0].elicitation;
  expect(form).toMatchObject({ fields: {
    n: { options: [{ id: "option:1" }] }, word: { options: [{ id: "🦊" }] }, mail: { options: [{ id: "a@b.c" }] },
  } });
  expect(result.content).toEqual({ n: 0, word: "🦊", mail: "a@b.c" });
});
