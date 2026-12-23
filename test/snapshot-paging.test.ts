import {
  applyItemDelta, decodeMessage, type DelegationItem, type EndStatus, type Run, type Session, type SessionEvent, type SessionItem,
  type Snapshot, type ToolItem, type Turn,
} from "@tenonade/protocol";
import { expect, it, onTestFinished } from "vitest";
import { clientFeatures } from "../src/peers/features.js";
import { Store, type NewEvent } from "../src/storage/store.js";
import { encodeFrame } from "../src/wire.js";
import { launch, phone } from "./socket.js";

const id = "s";
const config = {};
const paging = { ...clientFeatures, snapshotPaging: true };

function memory() {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const session: Session = { type: "Session", id, projectId: "work", runtimeId: "r", kind: "main", readOnly: false, canDelegate: true, config };
  store.commit(id, [{ type: "SessionCreated", session }]);
  run(store, "run");
  return store;
}

const run = (store: Store, runId: string) => store.commit(id, [{ type: "RunStarted",
  run: { type: "Run", id: runId, sessionId: id, runtimeId: "r", nativeSessionId: "n", status: "running" } }]);
const start = (store: Store, turnId: string, runId = "run", text = "x") => store.commit(id, [{ type: "TurnStarted",
  turn: { type: "Turn", id: turnId, runId, text, config, status: "running" } }]);
const end = (store: Store, turnId: string, status: EndStatus = "completed") => store.commit(id, [{ type: "TurnEnded", turnId, status }]);
const add = (store: Store, ...items: SessionItem[]) => store.commit(id, items.map(item => ({ type: "ItemAdded", item })));
const update = (store: Store, ...items: SessionItem[]) => store.commit(id, items.map(item => ({ type: "ItemUpdated", item })));

const notice = (name: string, turnId: string, text = name): SessionItem => ({ type: "notice", id: name, turnId, status: "completed", text });
const tool = (name: string, turnId: string, fields: Partial<ToolItem> = {}): ToolItem =>
  ({ type: "tool", id: name, turnId, kind: "read", status: "completed", title: name, rawInput: null, content: [], locations: [], ...fields });
const approval = (name: string, turnId: string, parentItemId: string) =>
  ({ type: "approval", id: name, turnId, parentItemId, prompt: "?", status: "pending", options: ["allowOnce", "deny"] }) satisfies SessionItem;
const notices = (store: Store, turnId: string, count: number, prefix = turnId) =>
  add(store, ...Array.from({ length: count }, (_, i) => notice(prefix + ":" + i, turnId)));

const ids = (items: { id: string }[] = []) => items.map(item => item.id);
const entities = <T extends "Run" | "Turn">(snapshot: Snapshot, type: T) =>
  snapshot.entities.filter((entity): entity is Extract<Run | Turn, { type: T }> => entity.type === type);

/** 检查每一页都放得进一帧、能解码，并且引用齐全。 */
function page(store: Store, limit: number, before?: string) {
  const result = store.snapshotPage(id, limit, before);
  const frame = JSON.parse(encodeFrame({ type: "Response", requestId: "x".repeat(200), result }));
  expect(decodeMessage(frame)).toEqual(frame);
  const items = [...result.outsideItems ?? [], ...result.items];
  const [has, turns, runs] = [items, entities(result, "Turn"), entities(result, "Run")].map(list => new Set(ids(list)));
  for (const item of items) {
    if (item.parentItemId) expect(has).toContain(item.parentItemId);
    if (item.type === "userMessage" && item.answersTo) expect(has).toContain(item.answersTo.itemId);
    if (item.turnId) expect(turns).toContain(item.turnId);
  }
  for (const turn of entities(result, "Turn")) {
    expect(runs).toContain(turn.runId);
    expect(turn.text).toBe("");
  }
  return result;
}

/** 照协议文档“分页”一节合并快照、旧页和事件的客户端。 */
class Reader {
  timeline: SessionItem[] = [];
  outside = new Map<string, SessionItem>();
  truncated = new Set<string>();
  before?: string;
  cursor: number;

  constructor(first: Snapshot) {
    this.cursor = first.cursor;
    this.merge(first);
  }

  private merge({ items, outsideItems = [], truncatedItems = [], before }: Snapshot) {
    const pick = (item: SessionItem) => {
      const held = this.outside.get(item.id);
      const open = held?.status === "pending" || held?.status === "running";
      if (held && (open || !this.truncated.has(item.id) || truncatedItems.includes(item.id))) return held;
      if (truncatedItems.includes(item.id)) this.truncated.add(item.id);
      else this.truncated.delete(item.id);
      return item;
    };
    this.timeline = [...items.map(pick), ...this.timeline];
    for (const item of items) this.outside.delete(item.id);
    for (const item of outsideItems) this.outside.set(item.id, pick(item));
    this.before = before;
  }

  older(result: Snapshot) {
    this.merge(result);
  }

  apply(event: SessionEvent) {
    expect(event.seq).toBe(this.cursor + 1);
    this.cursor = event.seq;
    if (event.type !== "ItemAdded" && event.type !== "ItemUpdated" && event.type !== "ItemDelta") return;
    const itemId = event.type === "ItemDelta" ? event.itemId : event.item.id;
    const at = this.timeline.findIndex(item => item.id === itemId);
    const held = this.timeline[at] ?? this.outside.get(itemId);
    if (event.type === "ItemDelta" && !held) return;
    const next = event.type === "ItemDelta" ? applyItemDelta(held!, event) : event.item;
    if (event.type === "ItemUpdated") this.truncated.delete(itemId);
    if (event.type === "ItemAdded") this.timeline.push(next);
    else if (at >= 0) this.timeline[at] = next;
    else this.outside.set(itemId, next);
  }

  catchUp(store: Store, through = store.highWater(id)) {
    for (const event of store.events(id, this.cursor, through)) this.apply(event);
  }
}

it("首屏取最近几条，逐页向前直到开头，不重复、不漏、顺序与整份快照一致", () => {
  const store = memory();
  for (const turn of ["a", "b", "c", "d"]) {
    start(store, turn);
    notices(store, turn, 10);
    end(store, turn);
  }
  const first = page(store, 12);
  expect(first.cursor).toBe(store.highWater(id));
  expect(ids(first.items)).toEqual(["c:8", "c:9", ...Array.from({ length: 10 }, (_, i) => "d:" + i)]);
  expect(first).not.toHaveProperty("outsideItems");
  expect(first).not.toHaveProperty("truncatedItems");
  const reader = new Reader(first);
  let pages = 1;
  while (reader.before) {
    const older = page(store, 12, reader.before);
    // 旧页只带本页条目所属的轮次和 Run。
    expect(older.entities.map(entity => entity.type)).not.toContain("Session");
    expect(new Set(ids(entities(older, "Turn")))).toEqual(new Set(older.items.map(item => item.turnId)));
    reader.older(older);
    pages++;
  }
  expect(pages).toBe(4);
  expect(reader.timeline).toEqual(store.snapshot(id).items);
  // 正好取完时不再给出位置。
  expect(page(store, 40)).not.toHaveProperty("before");
  expect(page(store, 39).before).toBe("a:1");
  expect(() => store.snapshotPage(id, 10, "missing")).toThrow(expect.objectContaining({ detail: expect.objectContaining({ code: "InvalidCursor" }) }));
});

it("窗口外未结束的条目连同父条目放在 outsideItems，之后的更新和增量都能接上", () => {
  const store = memory();
  start(store, "old");
  const batch: SessionItem = { type: "questionBatch", id: "batch", turnId: "old", status: "pending", questions: [{ title: "库", question: "用哪个？",
    options: [{ label: "A", description: "快" }, { label: "B", description: "稳" }] }] };
  const delegation: DelegationItem = { type: "delegation", id: "d", turnId: "old", status: "running", task: "x", notification: "none",
    delegation: { type: "Delegation", id: "d", rootSessionId: id, parentSessionId: id, childSessionId: "child", depth: 1, deviceId: "test",
      runtimeId: "r", projectId: "work", state: "running", revision: 0 } };
  add(store, notice("start", "old"), batch, delegation);
  end(store, "old");
  start(store, "now");
  const subagent: SessionItem = { type: "subagent", id: "sub", turnId: "now", childSessionId: "native", status: "running", task: "查一下" };
  // 父条目已经结束，子条目仍在等。
  add(store, tool("group", "now"), tool("call", "now", { status: "pending", parentItemId: "group" }), approval("ask", "now", "call"), subagent);
  notices(store, "now", 30);

  const first = page(store, 5);
  expect(ids(first.items)).toEqual(["now:25", "now:26", "now:27", "now:28", "now:29"]);
  expect(ids(first.outsideItems)).toEqual(["batch", "d", "group", "call", "ask", "sub"]);
  const reader = new Reader(first);
  store.commit(id, [{ type: "ItemDelta", itemId: "sub", field: "result", delta: "查到" },
    { type: "ItemDelta", itemId: "sub", field: "result", delta: "了", endStatus: "completed" }]);
  update(store, { ...approval("ask", "now", "call"), status: "answered", decision: "allowOnce", decidedBy: "user" });
  update(store, tool("call", "now", { parentItemId: "group" }), { ...batch, status: "skipped" });
  reader.catchUp(store);
  expect(reader.outside.get("sub")).toMatchObject({ status: "completed", result: "查到了" });
  expect(reader.outside.get("ask")).toMatchObject({ status: "answered" });
  expect(reader.outside.get("batch")).toMatchObject({ status: "skipped" });
  while (reader.before) reader.older(page(store, 5, reader.before));
  expect(reader.outside.size).toBe(0);
  expect(reader.timeline).toEqual(store.snapshot(id).items);
});

it("已结束的旧条目重新变为等待时，凭 ItemUpdated 就能看到", () => {
  const store = memory();
  start(store, "a");
  const batch = { type: "questionBatch", id: "batch", turnId: "a", status: "skipped", questions: [{ title: "库", question: "用哪个？",
    options: [{ label: "A", description: "快" }, { label: "B", description: "稳" }] }] } satisfies SessionItem;
  add(store, batch);
  notices(store, "a", 10);
  const first = page(store, 3);
  expect(first).not.toHaveProperty("outsideItems");
  const reader = new Reader(first);
  update(store, { ...batch, status: "pending" });
  reader.catchUp(store);
  expect(reader.outside.get("batch")).toMatchObject({ status: "pending" });
  expect(ids(reader.timeline)).toEqual(["a:7", "a:8", "a:9"]);
  expect(ids(page(store, 3).outsideItems)).toEqual(["batch"]);
});

it("页边界落在审批和工具、回答和提问卡之间时，各页都带上被引用的条目", () => {
  const store = memory();
  start(store, "a");
  add(store, { type: "questionBatch", id: "batch", turnId: "a", status: "answered", results: [{ option: 0 }], questions: [{ title: "库",
    question: "用哪个？", options: [{ label: "A", description: "快" }, { label: "B", description: "稳" }] }] });
  notices(store, "a", 3);
  add(store, tool("call", "a"), { ...approval("ask", "a", "call"), status: "answered", decision: "deny", decidedBy: "user" });
  end(store, "a");
  start(store, "b");
  add(store, { type: "userMessage", id: "reply", turnId: "b", status: "completed", text: "A", answersTo: { itemId: "batch" } });
  const first = page(store, 2);
  expect(ids(first.items)).toEqual(["ask", "reply"]);
  expect(ids(first.outsideItems)).toEqual(["batch", "call"]);
  expect(first.before).toBe("ask");
  const older = page(store, 2, first.before);
  expect(ids(older.items)).toEqual(["a:2", "call"]);
  expect(older).not.toHaveProperty("outsideItems");
});

it("首屏带最近两轮和当前 Run，只有一轮在进行时也知道上一轮的结果", () => {
  const store = memory();
  for (let i = 0; i < 20; i++) {
    start(store, "t" + i, "run", "很长的输入".repeat(1000));
    notices(store, "t" + i, 2);
    end(store, "t" + i, i === 19 ? "failed" : "completed");
  }
  store.commit(id, [{ type: "UsageUpdated", runId: "run", inputTokens: 1, outputTokens: 2 },
    { type: "RunEnded", runId: "run", status: "completed" }]);
  run(store, "next");
  let first = page(store, 1);
  expect(entities(first, "Turn")).toMatchObject([{ id: "t18", status: "completed" }, { id: "t19", status: "failed" }]);
  expect(ids(entities(first, "Run"))).toEqual(["run", "next"]);
  expect(first.entities[0]).toEqual(store.session(id));
  expect(first.usage).toMatchObject({ runId: "run", inputTokens: 1 });
  start(store, "live", "next");
  first = page(store, 1);
  expect(first.items).toMatchObject([{ type: "error", turnId: "t19" }]);
  expect(entities(first, "Turn")).toMatchObject([{ id: "t19", status: "failed" }, { id: "live", status: "running" }]);
  const older = page(store, 1, first.before);
  expect(older.entities).toMatchObject([{ type: "Run", id: "run" }, { type: "Turn", id: "t19" }]);
  expect(older).not.toHaveProperty("usage");
});

it("翻页期间新增、更新和增量交错，合并后与整份快照一致", () => {
  const store = memory();
  start(store, "a");
  const message = (text: string, status: "running" | "completed" = "running"): SessionItem =>
    ({ type: "subagent", id: "again", turnId: "a", childSessionId: "native", task: "x", status, result: text });
  add(store, notice("head", "a"), message("旧结果", "completed"));
  notices(store, "a", 30);
  const reader = new Reader(page(store, 8));
  const delta = (text: string): NewEvent => ({ type: "ItemDelta", itemId: "again", field: "result", delta: text });

  // 事件还在路上时读旧页：页里已含增量，随后补到的事件不能重复追加。
  let round = 0;
  while (reader.before) {
    add(store, notice("new" + round, "a"));
    update(store, message("第" + round));
    store.commit(id, [delta("次"), delta("！")]);
    const older = page(store, 8, reader.before);
    store.commit(id, [delta("完")]);
    if (round % 2) reader.catchUp(store, store.highWater(id) - 2);
    reader.older(older);
    round++;
  }
  reader.catchUp(store);
  expect(round).toBeGreaterThan(2);
  expect(reader.timeline).toEqual(store.snapshot(id).items);
  expect(reader.timeline.find(item => item.id === "again")).toMatchObject({ result: `第${round - 1}次！完` });
});

it("几条很大的条目按大小提前截断，翻页仍能取全", () => {
  const store = memory();
  start(store, "a");
  for (let i = 0; i < 8; i++) add(store, notice("big" + i, "a", "字".repeat(130_000)));
  const first = page(store, 50);
  expect(ids(first.items)).toEqual(["big6", "big7"]);
  expect(first).not.toHaveProperty("truncatedItems");
  const reader = new Reader(first);
  while (reader.before) reader.older(page(store, 50, reader.before));
  expect(ids(reader.timeline)).toEqual(Array.from({ length: 8 }, (_, i) => "big" + i));
  expect(reader.truncated.size).toBe(0);
});

it("单独一条就超限时截短，只留末尾并标明，运行中的仍能接上增量", () => {
  const store = memory();
  start(store, "a");
  const running = tool("run", "a", { kind: "execute", status: "running", command: "make", output: "" });
  add(store, notice("before", "a"), running);
  for (let i = 0; i < 4; i++) store.commit(id, [{ type: "ItemDelta", itemId: "run", field: "output", delta: "🦊".repeat(200_000) + i }]);
  expect(() => store.snapshot(id)).toThrow("Snapshot exceeds 1 MiB");
  const first = page(store, 10);
  expect(ids(first.items)).toEqual(["before", "run"]);
  expect(first.truncatedItems).toEqual(["run"]);
  const [, short] = first.items;
  expect(short).toMatchObject({ type: "tool", status: "running", command: "make", output: expect.stringMatching(/^🦊+3$/u) });
  const reader = new Reader(first);
  store.commit(id, [{ type: "ItemDelta", itemId: "run", field: "output", delta: "完", endStatus: "completed", exitCode: 0 }]);
  reader.catchUp(store);
  expect(reader.timeline[1]).toMatchObject({ status: "completed", exitCode: 0, output: expect.stringMatching(/3完$/) });

  // 结束后翻到它所在的页，规则相同。
  notices(store, "a", 3);
  const older = page(store, 10, page(store, 3).before);
  expect(older.truncatedItems).toEqual(["run"]);
  expect(ids(older.items)).toEqual(["before", "run"]);
  expect(older.items[1]).toMatchObject({ status: "completed", output: expect.stringMatching(/3完$/) });
});

it("多个很大的待处理条目都带上，截短后连同工具放进一帧，最近一条仍完整", () => {
  const store = memory();
  start(store, "a");
  const diff = { type: "diff" as const, path: "/a.ts", oldText: "旧".repeat(100_000), newText: "新".repeat(100_000),
    hunks: [], additions: 1, deletions: 1, truncated: false };
  for (const name of ["1", "2", "3"]) {
    add(store, tool("tool" + name, "a", { kind: "edit", status: "pending", rawInput: { text: "x".repeat(300_000) }, content: [diff] }),
      { ...approval("ask" + name, "a", "tool" + name), diffs: [diff] });
  }
  notices(store, "a", 20);
  add(store, notice("last", "a", "y".repeat(400_000)));
  const first = page(store, 5);
  expect(ids(first.outsideItems)).toEqual(["tool1", "ask1", "tool2", "ask2", "tool3", "ask3"]);
  expect(new Set(first.truncatedItems)).toEqual(new Set(ids(first.outsideItems)));
  expect(first.outsideItems![1]).toMatchObject({ status: "pending", options: ["allowOnce", "deny"],
    diffs: [{ path: "/a.ts", additions: 1, deletions: 1, truncated: true }] });
  expect(first.items.at(-1)).toMatchObject({ id: "last", text: "y".repeat(400_000) });

  // 父条目以截短的样子先到，结束后翻到它所在的页时换成完整的。
  const reader = new Reader(first);
  for (const name of ["1", "2", "3"]) {
    update(store, { ...approval("ask" + name, "a", "tool" + name), status: "answered", decision: "deny", decidedBy: "user" },
      tool("tool" + name, "a", { kind: "edit", status: "failed" }));
  }
  reader.catchUp(store);
  while (reader.before) reader.older(page(store, 5, reader.before));
  expect(reader.truncated.size).toBe(0);
  expect(reader.timeline).toEqual(store.snapshot(id).items);
});

it("工具的路径列表过大时省略，首屏仍能取出", () => {
  const store = memory();
  start(store, "a");
  const locations = Array.from({ length: 6000 }, (_, i) => ({ path: "/work/" + "目录/".repeat(12) + i }));
  add(store, ...["one", "two"].map(name => tool(name, "a", { status: "running", rawInput: { name }, locations })));
  const first = page(store, 10);
  expect(first.truncatedItems).toEqual(["one", "two"]);
  expect(first.items).toMatchObject(["one", "two"].map(title => ({ title, status: "running", rawInput: null, locations: [] })));
});

it("工具改动的文件过多时省略 diff，首屏仍能取出", () => {
  const store = memory();
  start(store, "a");
  const content = Array.from({ length: 6000 }, (_, i) => ({ type: "diff" as const, path: "/work/" + "目录/".repeat(6) + i,
    hunks: [], additions: 1, deletions: 1, truncated: false }));
  add(store, ...["one", "two"].map(name => tool(name, "a", { kind: "edit", status: "running", content })));
  const first = page(store, 10);
  expect(first.truncatedItems).toEqual(["one", "two"]);
  expect(first.items).toMatchObject(["one", "two"].map(title => ({ title, status: "running", content: [{ type: "markdown" }] })));
});

it("审批涉及的文件过多时省略 diff，其余内容不变，首屏仍能取出", () => {
  const store = memory();
  start(store, "a");
  const diffs = Array.from({ length: 6000 }, (_, i) => ({ type: "diff" as const, path: "/work/" + "目录/".repeat(6) + i,
    hunks: [], additions: 1, deletions: 1, truncated: false }));
  const ask = { ...approval("ask", "a", "call"), prompt: "改名".repeat(2000) };
  add(store, tool("call", "a", { kind: "edit", status: "pending", content: diffs }), { ...ask, diffs });
  notices(store, "a", 3);
  const first = page(store, 2);
  expect(first.truncatedItems).toEqual(["call", "ask"]);
  expect(first.outsideItems![1]).toMatchObject({ ...ask, diffs: undefined });
});

it("父条目与子条目合计放不下时一起截短，翻到父条目时换成完整内容", () => {
  const store = memory();
  start(store, "a");
  add(store, tool("call", "a", { rawInput: "r".repeat(700_000) }),
    { ...approval("ask", "a", "call"), prompt: "p".repeat(700_000), status: "answered", decision: "deny", decidedBy: "user" });
  const reader = new Reader(page(store, 1));
  expect(reader.truncated).toEqual(new Set(["call", "ask"]));
  reader.older(page(store, 1, reader.before));
  expect(reader.truncated).toEqual(new Set(["ask"]));
  expect(reader.timeline[0]).toEqual(store.item(id, "call"));
});

it("协商后积压过多一律提示重取，按窗口取快照再从新水位继续", async () => {
  const { files, client, create } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "large-tools" });
  await expect(client.request({ type: "GetSnapshot", sessionId })).rejects.toMatchObject({ detail: { code: "FrameTooLarge" } });
  const { call, send, frames, features } = await phone(files.socket, paging);
  expect(features.snapshotPaging).toBe(true);
  async function subscribe(cursor: number) {
    const result = await call({ type: "Subscribe", sessionId, cursor });
    if (result.type !== "Subscribed") throw new Error("Expected stream");
    send({ type: "Credit", streamId: result.streamId, credit: 100 });
    return result.streamId;
  }
  const slow = await subscribe(0);
  await expect.poll(() => frames.at(-1)).toEqual({ type: "StreamEnd", streamId: slow });
  const stream = frames.filter(frame => frame.type === "StreamData");
  expect(stream).toMatchObject([{ event: { type: "SnapshotRequired", sessionId } }]);
  const snapshot = await call({ type: "GetSnapshot", sessionId, limit: 50 });
  if (snapshot.type !== "Snapshot") throw new Error("Expected snapshot");
  expect(snapshot.items).toHaveLength(50);
  expect(snapshot.cursor).toBe(stream[0]!.event.seq);
  expect(await call({ type: "GetSnapshot", sessionId, limit: 50, before: snapshot.before })).toMatchObject({ items: { length: 50 } });

  await subscribe(snapshot.cursor);
  await client.request({ type: "SendTurn", sessionId, text: "next" });
  await expect.poll(() => frames.flatMap(frame => frame.type === "StreamData" ? [frame.event.type] : []).at(-1)).toBe("TurnEnded");
  expect(frames.filter(frame => frame.type === "StreamData")[1]!.event.seq).toBe(snapshot.cursor + 1);
}, 20_000);

it("未协商和 MCP 连接不能分页，不带参数时结果与原来相同", async () => {
  const { files, client, create } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "hi" });
  await expect.poll(async () => (await client.request({ type: "GetSnapshot", sessionId })).entities.at(-1)).toMatchObject({ status: "completed" });
  const old = await phone(files.socket, clientFeatures);
  const agent = await phone(files.socket, paging, { sessionId });
  for (const { features, call } of [old, agent]) {
    expect(features.snapshotPaging).toBe(false);
    await expect(call({ type: "GetSnapshot", sessionId, limit: 1 })).rejects.toThrow("PeerUnsupported");
  }
  const full = await client.request({ type: "GetSnapshot", sessionId });
  expect(entities(full, "Turn")[0]!.text).toBe("hi");
  for (const field of ["before", "outsideItems", "truncatedItems"]) expect(full).not.toHaveProperty(field);
  for (const { call } of [old, await phone(files.socket, paging)]) expect(await call({ type: "GetSnapshot", sessionId })).toEqual(full);
});
