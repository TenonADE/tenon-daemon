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
  /** daemon 自己的 Store，直接写条目时推送照常发出。 */
  async function liveStore() {
    const listing = vi.spyOn(Store.prototype, "activities");
    await phone();
    const store = listing.mock.contexts[0] as Store;
    listing.mockRestore();
    return store;
  }
  return { ...context, id, phone, send, liveStore };
}

it.each([
  ["## 结论\n\n**已修好**，见 [说明](https://a.test/x) 和 `core.ts`。", "结论 已修好，见 说明 和 core.ts。"],
  ["- [x] 第一项\n- *第二项*\n> 引用", "第一项 第二项 引用"],
  ["```ts\nconst snake_case_name = 2 * 3 * 4;\n```", "const snake_case_name = 2 * 3 * 4;"],
  ["```ui chart\ntitle: 每日提交\n\n| 日 | 次 |\n```\n已完成", "每日提交 已完成"],
  ["~~~ui usage\n| 名称 | 已用 | 总量 |", "usage"],
  ["---\n  \t多个\r\n\n空白\u0007 ", "多个 空白"],
  ["x".repeat(121), "x".repeat(119) + "…"],
  ["🦊".repeat(200), "🦊".repeat(119) + "…"],
])("回复去掉 Markdown，压成一行并限长", (text, expected) => {
  expect(activityText(text, true)).toBe(expected);
});

it("工具标题和出错原因保留原文", () => {
  expect(activityText("rg '**' `src`\n--files", false)).toBe("rg '**' `src` --files");
});

it("Domo 按用户发言时间更新列表，插件唤醒、来信和回复不改变它，唤醒期间的插话计入", async () => {
  const { id, send, phone, liveStore } = await setup();
  const store = await liveStore();
  const { pushes, list } = await phone();
  expect(await list()).not.toHaveProperty("lastUserMessageAt");
  const first = await send("看看进度");
  await vi.waitFor(() => expect(pushes().at(-1)?.status).toBe("completed"));
  const firstAt = store.snapshot(id).items.find(i => i.type === "userMessage")!.startedAt!;
  expect(pushes().at(-1)?.lastUserMessageAt).toBe(firstAt);
  const turnId = "plugin-wake";
  const message = { type: "userMessage", turnId, text: "进度", status: "completed" } as const;
  store.commit(id, [
    { type: "TurnStarted", turn: { ...first, id: turnId, status: "running", text: message.text, origin: { kind: "plugin", pluginId: "boss" } } },
    { type: "ItemAdded", item: { ...message, id: "wake" } },
    { type: "ItemAdded", item: { ...message, id: "from-peer", origin: { kind: "session", sessionId: "other" } } },
    { type: "ItemAdded", item: { ...message, id: "from-plugin", origin: { kind: "plugin", pluginId: "boss" } } },
  ]);
  expect((await list())?.lastUserMessageAt).toBe(firstAt);
  store.commit(id, [{ type: "ItemAdded", item: { ...message, id: "steer" } }]);
  const sentAt = store.item(id, "steer")!.startedAt!;
  expect(sentAt).toBeGreaterThan(firstAt);
  await vi.waitFor(() => expect(pushes().at(-1)?.lastUserMessageAt).toBe(sentAt));
  store.commit(id, [
    { type: "ItemAdded", item: { type: "agentMessage", turnId, id: "reply", status: "completed", text: "收到" } },
    { type: "TurnEnded", turnId, status: "completed" },
  ]);
  expect(await (await phone()).list()).toMatchObject({ text: "收到", lastUserMessageAt: sentAt });
  expect(await (await phone(false)).list()).not.toHaveProperty("lastUserMessageAt");
});

it("总管等审批时是要批准的事，跑完是最近的回复，普通会话没有", async () => {
  const { id, create, client, phone, send, driver } = await setup();
  const { id: normal } = await create();
  const { list, pushes } = await phone();
  expect(await list()).not.toHaveProperty("text");
  await send("approve");
  await vi.waitFor(async () => expect(await list()).toMatchObject({ status: "running", waitingCount: 1, text: "Read file?" }));
  // 等用户的推送马上带上文字。
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ waitingCount: 1, text: "Read file?" }));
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

it("等用户处理时是最早一条要决定的事，逐条处理后依次换掉，都处理完按状态给出", async () => {
  const { phone, send, id, driver, runtime, liveStore } = await setup();
  const store = await liveStore();
  const { pushes, list } = await phone();
  const { id: turnId } = await send("wait") as { id: string };
  await driver.ready.promise;
  const put = (item: SessionItem, type: "ItemAdded" | "ItemUpdated" = "ItemAdded") => store.commit(id, [{ type, item }]);
  const shown = (waitingCount: number, text: string) =>
    vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ status: "running", waitingCount, text }));
  const tool = { type: "tool", id: "tool", turnId, kind: "execute", status: "pending", title: "Bash", command: "git push \\\n  origin release",
    output: "", rawInput: null, content: [], locations: [] } satisfies SessionItem;
  const base = { turnId, parentItemId: "tool", status: "pending" } as const;
  const approval = { ...base, type: "approval", id: "approval", prompt: "Claude wants to run a command\nBash", options: ["allowOnce", "deny"] } satisfies SessionItem;
  const noCommand = { ...approval, id: "read", parentItemId: "other", prompt: "\nRead **.env**\n{\"path\":\".env\"}" } satisfies SessionItem;
  const secret = { ...base, type: "question", id: "secret", prompt: "**发布**用的令牌？", options: [], multiSelect: false, allowFreeText: true, secret: true } satisfies SessionItem;
  const batch = { type: "questionBatch", id: "batch", turnId, status: "pending", questions: [{ title: "发布时间", question: "什么时候发布？",
    options: [{ label: "今天", description: "快" }, { label: "明天", description: "稳" }] }] } satisfies SessionItem;
  const task = { type: "delegation", id: "task", turnId, status: "pending", task: "\n## 修复登录\n先看日志", notification: "none",
    delegation: { type: "Delegation", id: "d", rootSessionId: id, parentSessionId: id, depth: 1, deviceId: runtime.deviceId, runtimeId: runtime.id,
      projectId: "work", state: "queued", revision: 0, permissionRequest: { harness: "fake", parentMode: "auto", requestedMode: "full-access" } } } satisfies SessionItem;
  put(tool);
  put({ ...tool, id: "other", kind: "read", command: undefined, output: undefined } as unknown as SessionItem);
  for (const item of [approval, noCommand, secret, batch, task]) put(item);
  await shown(5, "git push \\ origin release");
  // 上级会话正在判断的审批不用用户处理。
  put({ ...approval, reviewingSession: "parent" }, "ItemUpdated");
  await shown(4, "Read **.env**");
  put({ ...approval, status: "answered", decision: "deny", decidedBy: "user" }, "ItemUpdated");
  put({ ...noCommand, status: "answered", decision: "deny", decidedBy: "user" }, "ItemUpdated");
  await shown(3, "发布用的令牌？");
  put({ ...secret, status: "answered" }, "ItemUpdated");
  await shown(2, "发布时间");
  put({ ...batch, status: "skipped" }, "ItemUpdated");
  await shown(1, "修复登录");
  put({ ...task, task: "** **" }, "ItemUpdated");
  // 取不到文字时按状态给出。
  await vi.waitFor(async () => expect(await list()).toMatchObject({ waitingCount: 1, text: "Bash" }));
  put({ ...task, status: "cancelled", reason: "Denied", delegation: { ...task.delegation, state: "cancelled",
    permissionRequest: { ...task.delegation.permissionRequest, decision: "deny" } } }, "ItemUpdated");
  await shown(0, "Bash");
});

it("跑时先用这一轮最近的回复，还没有回复时用最近的工具调用", async () => {
  const { phone, send, id, driver, liveStore } = await setup();
  const store = await liveStore();
  const { list } = await phone();
  await send("上一轮的回复");
  await vi.waitFor(async () => expect(await list()).toMatchObject({ status: "completed", text: "上一轮的回复" }));
  const { id: turnId } = await send("wait") as { id: string };
  await driver.ready.promise;
  const text = async () => (await list())!.text;
  const add = (item: SessionItem) => store.commit(id, [{ type: "ItemAdded", item }]);
  const base = { type: "tool" as const, turnId, status: "completed" as const, rawInput: null, content: [], locations: [] };
  const reply = (id: string, text: string): SessionItem => ({ type: "agentMessage", id, turnId, status: "completed", text });
  expect(await text()).toBeUndefined();
  add({ ...base, id: "t1", kind: "other", title: "mcp__tenon__delegate" });
  expect(await text()).toBe("mcp__tenon__delegate");
  add({ ...base, id: "t2", kind: "read", title: "Read", locations: [{ path: "/repo/src/a.ts" }, { path: "/repo/b.ts" }] });
  expect(await text()).toBe("Read /repo/src/a.ts");
  add({ ...base, id: "t3", kind: "read", title: "Read src/a.ts", locations: [{ path: "/repo/src/a.ts" }] });
  expect(await text()).toBe("Read src/a.ts");
  add({ ...base, id: "t4", kind: "execute", title: "Bash", command: "pnpm test\n", output: "", locations: [{ path: "/repo" }] });
  expect(await text()).toBe("pnpm test");
  add(reply("blank", " \n"));
  expect(await text()).toBe("pnpm test");
  add(reply("m1", "我先核对**安装包签名**。"));
  add({ ...base, id: "t5", kind: "execute", title: "Bash", command: "codesign -v", output: "" });
  add(reply("blank2", ""));
  expect(await text()).toBe("我先核对安装包签名。");
  add(reply("m2", "签名没问题，开始打包。"));
  expect(await text()).toBe("签名没问题，开始打包。");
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
  const { phone, send, id, driver, liveStore } = await setup();
  const store = await liveStore();
  const current = await phone();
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
