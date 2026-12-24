import type { SessionItem } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { activityText } from "../src/core/activity-text.js";
import { clientFeatures } from "../src/peers/features.js";
import { Store } from "../src/storage/store.js";
import { bossPlugin } from "./helpers.js";
import { launch, phone as raw } from "./socket.js";

async function setup() {
  const context = await launch();
  const { client, runtime, files } = context;
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const { id } = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  async function phone(sessionOrganization = true) {
    const { frames, call } = await raw(files.socket, { ...clientFeatures, sessionActivity: true, sessionOrganization });
    const list = async (sessionId = id) => {
      const result = await call({ type: "ListSessions" });
      return result.type === "ListSessionsResult" ? result.activities!.find(a => a.sessionId === sessionId)! : undefined;
    };
    const pushes = (sessionId = id) => frames.flatMap(f => f.type === "ActivityUpdated" && f.activity.sessionId === sessionId ? [f.activity] : []);
    await call({ type: "ListSessions", subscribe: true });
    return { call, list, pushes };
  }
  const send = (text: string, sessionId = id) => client.request({ type: "SendTurn", sessionId, text });
  return { ...context, id, phone, send };
}

it.each([
  ["## 结论\n\n**已修好**，见 [说明](https://a.test/x) 和 `core.ts`。", "结论 已修好，见 说明 和 core.ts。"],
  ["- [x] 第一项\n- *第二项*\n> 引用", "第一项 第二项 引用"],
  ["```ts\nconst snake_case_name = 2 * 3 * 4;\n```", "const snake_case_name = 2 * 3 * 4;"],
  ["---\n  \t多个\r\n\n空白\u0007 ", "多个 空白"],
  ["x".repeat(121), "x".repeat(119) + "…"],
  ["🦊".repeat(200), "🦊".repeat(119) + "…"],
])("回复去掉 Markdown，压成一行并限长", (text, expected) => {
  expect(activityText(text, true)).toBe(expected);
});

it("工具标题和出错原因保留原文", () => {
  expect(activityText("rg '**' `src`\n--files", false)).toBe("rg '**' `src` --files");
});

it("总管跑时是工具标题或回复，跑完是最近的回复，普通会话没有", async () => {
  const { id, create, client, phone, send, driver } = await setup();
  const { id: normal } = await create();
  const { list, pushes } = await phone();
  expect(await list()).not.toHaveProperty("text");
  await send("approve");
  await vi.waitFor(async () => expect(await list()).toMatchObject({ status: "running", waitingCount: 1, text: "read" }));
  // 等用户的推送马上带上文字。
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ waitingCount: 1, text: "read" }));
  const { items } = await client.request({ type: "GetSnapshot", sessionId: id });
  await client.request({ type: "DecideApproval", sessionId: id, approvalId: items.find(i => i.type === "approval")!.id, decision: "allowOnce" });
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ status: "completed", text: "allowOnce" }));

  // 新的一轮还没有内容时不带旧文字，取消后回到最近的回复。
  const { id: turnId } = await send("wait") as { id: string };
  await driver.ready.promise;
  await vi.waitFor(() => expect(pushes().at(-1)!.status).toBe("running"));
  expect(pushes().at(-1)).not.toHaveProperty("text");
  await client.request({ type: "CancelTurn", sessionId: id, turnId });
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ status: "cancelled", text: "allowOnce" }));

  await send("**hi**", normal);
  await vi.waitFor(() => expect(pushes(normal).at(-1)!.status).toBe("completed"));
  for (const activity of [await list(normal), ...pushes(normal)]) expect(activity).not.toHaveProperty("text");
});

it("出错时是出错原因", async () => {
  const { phone, send, driver } = await setup();
  const { pushes } = await phone();
  await send("crash");
  await driver.ready.promise;
  driver.child!.kill();
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ status: "failed", text: expect.stringContaining("Process exited") }));
});

it("回复一直在写时每秒最多推一次，停下后推出最后的文字，未协商时不推", async () => {
  const { phone, send, id, driver } = await setup();
  const listing = vi.spyOn(Store.prototype, "activities");
  const current = await phone();
  const store = listing.mock.contexts[0] as Store;
  listing.mockRestore();
  const old = await phone(false);
  const { id: turnId } = await send("wait") as { id: string };
  await driver.ready.promise;
  await vi.waitFor(() => expect(current.pushes()).toHaveLength(1));
  const reply: SessionItem = { type: "agentMessage", id: "m", turnId, status: "running", text: "" };
  store.commit(id, [{ type: "ItemAdded", item: reply }]);
  const started = Date.now();
  let text = "";
  while (Date.now() - started < 2300) {
    text += "字";
    store.commit(id, [{ type: "ItemDelta", itemId: "m", field: "text", delta: "字" }]);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await vi.waitFor(() => expect(current.pushes().at(-1)!.text).toBe(text), 3000);
  const count = current.pushes().length;
  expect(count).toBeGreaterThanOrEqual(3);
  expect(count).toBeLessThanOrEqual(5);
  // 文字没变就不再推。
  store.commit(id, [{ type: "ItemUpdated", item: { ...reply, text } }]);
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(current.pushes()).toHaveLength(count);
  expect(old.pushes()).toHaveLength(1);
  for (const activity of [await old.list(), ...old.pushes()]) expect(activity).not.toHaveProperty("text");
}, 15_000);
