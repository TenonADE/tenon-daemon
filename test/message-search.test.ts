import { PROTOCOL_VERSIONS, type SearchMessages } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { clientFeatures } from "../src/peers/features.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";
import { launch, phone } from "./socket.js";

const search = (query: string, limit = 20): SearchMessages => ({ type: "SearchMessages", query, limit });

it("按原文字面查找，归档后仍能定位，分叉不重复，CLI 与协议返回相同", async () => {
  const { client, create, home } = await launch();
  const { id: sessionId } = await create();
  const keyword = "中文 Tenon%_'\".[*]\\";
  const text = "😀".repeat(26) + "A" + keyword + "B" + "😀".repeat(26);
  const turn = await client.request({ type: "SendTurn", sessionId, text });
  const snapshot = await vi.waitFor(async () => {
    const snap = await client.request({ type: "GetSnapshot", sessionId });
    expect(snap.entities.at(-1)).toMatchObject({ status: "completed" });
    return snap;
  });
  await client.request({ type: "ForkSession", sessionId, at: { kind: "turn", id: turn.id } });
  await client.request({ type: "UpdateSession", sessionId, title: "测试", archived: true });
  const result = await client.request(search("  " + keyword.toUpperCase() + "\n"));
  expect(result.hasMore).toBe(false);
  expect(result.matches).toEqual(snapshot.items.toReversed().map(({ id, startedAt, type }) => ({
    sessionId, itemId: id, role: type === "agentMessage" ? "assistant" : "user", startedAt,
    archived: true, projectId: "work", title: "测试", snippet: "😀".repeat(23) + "A" + keyword + "B" + "😀".repeat(23),
    matchStart: 47, matchEnd: 47 + keyword.length,
  })));
  expect(await useCli(home)("session", "search", keyword, "--limit", "20")).toEqual(result);
  for (const query of [" ", "Tenon%X", "Tenon_", "Tenon%_X"]) {
    expect(await client.request(search(query))).toEqual({ type: "MessageMatches", matches: [], hasMore: false });
  }
});

it("跳过工具、思考、自动消息、附件和拼接问答，先脱敏再匹配并截取", async () => {
  const { create, store, call } = testCore(new FakeRuntime());
  const { id } = await create();
  const turnId = "t";
  const base = { turnId, status: "completed", text: "隐藏" } as const;
  const user = { ...base, type: "userMessage" } as const;
  store.commit(id, [
    { type: "TurnStarted", turn: { type: "Turn", id: turnId, runId: store.lastRun(id).id, status: "running", config: {},
      text: "隐藏", origin: { kind: "plugin", pluginId: "probe" } } },
    { type: "ItemAdded", item: { ...user, id: "wake" } },
    { type: "ItemAdded", item: { ...user, id: "steer", text: "隐藏插话", origin: { kind: "session", sessionId: "s" } } },
    { type: "ItemAdded", item: { ...user, id: "reply", text: "隐藏回复", replyFrom: "s" } },
    { type: "ItemAdded", item: { ...user, id: "review", text: '<tenon-event kind="approval">隐藏</tenon-event>' } },
    { type: "ItemAdded", item: { ...base, type: "reasoning", id: "reason" } },
    { type: "ItemAdded", item: { type: "tool", id: "cmd", turnId, kind: "execute", status: "completed",
      title: "command", command: "echo", output: "隐藏", locations: [], content: [], rawInput: null } },
    { type: "ItemAdded", item: { ...user, id: "file", text: "", attachments: [
      { id: crypto.randomUUID(), name: "隐藏.txt", size: 12, mimeType: "text/plain" }] } },
    { type: "ItemAdded", item: { ...user, id: "answer", text: "隐藏问答\n正文", answersTo: { itemId: "q", text: "正文" } } },
    { type: "ItemAdded", item: { ...base, type: "agentMessage", id: "a", text: "隐藏密文 正文" } },
  ]);
  store.remote.filterReceipt(turnId, text => text.replaceAll("隐藏密文", "[redacted]"));
  expect(await call(search("隐藏"))).toMatchObject({ matches: [], hasMore: false });
  expect(await call(search("正文"))).toMatchObject({ matches: [
    { itemId: "a", snippet: "[redacted] 正文", matchStart: 11, matchEnd: 13 },
    { itemId: "answer", snippet: "正文" },
  ] });
});

it("委派任务不算用户输入，归档上级后仍能查子对话回复", async () => {
  const { client, create, runtime } = await launch();
  const { id: sessionId } = await create();
  const { childSessionId } = await client.request({ type: "Delegate", sessionId, delegationId: "d", canDelegate: false,
    targetRuntimeId: runtime.id, task: "子对话", notification: "none" });
  await vi.waitFor(() => client.request({ type: "UpdateSession", sessionId, archived: true }));
  expect(await client.request(search("子对话"))).toMatchObject({
    matches: [{ role: "assistant", sessionId: childSessionId, archived: true, projectId: "work" }], hasMore: false,
  });
});

it("新对话不挤掉较早的命中，单个对话和总条数截断都返回 hasMore", async () => {
  const { create, call } = testCore(new FakeRuntime());
  const sessions: string[] = [];
  for (const n of [1, 2, 3]) {
    const { id } = await create();
    sessions.unshift(id);
    await call({ type: "SendTurn", sessionId: id, text: "相同" + n });
  }
  await vi.waitFor(async () => expect(await call(search("相同", 2))).toMatchObject({
    matches: sessions.slice(0, 2).map(sessionId => ({ sessionId })), hasMore: true,
  }));
  expect(await call(search("相同3", 2))).toMatchObject({ matches: [{ role: "assistant" }], hasMore: true });
  expect(await call(search("相同3", 4))).toMatchObject({ matches: [{ role: "assistant" }, { role: "user" }], hasMore: false });
});

it("Cancel 中止服务端扫描，同连接仍可发请求", async () => {
  const { create, client } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "查找" });
  const pending = client.request(search("没有"), "old");
  client.cancel("old");
  await expect(pending).rejects.toMatchObject({ detail: { code: "Cancelled" } });
  expect(await client.request(search("查找"))).toMatchObject({ type: "MessageMatches" });
});

it("旧客户端没有正文搜索能力，新客户端不向旧 daemon 发送搜索命令", async () => {
  const { files } = await launch();
  const old = await phone(files.socket, { fileSearch: true });
  expect(old.features.messageSearch).toBe(false);
  const send = vi.fn();
  const client = new Client(send, vi.fn(), clientFeatures);
  const hello = client.hello();
  client.receive({ type: "Welcome", versions: PROTOCOL_VERSIONS, version: 4, features: { fileSearch: true },
    device: { type: "Device", id: "d", name: "old" } });
  await hello;
  await expect(client.request(search("查找"))).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  expect(send).toHaveBeenCalledOnce();
});
