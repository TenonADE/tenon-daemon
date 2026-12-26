import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, writePrivateJson } from "../src/paths.js";
import { openDatabase } from "../src/storage/database.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { subscribe } from "./socket.js";

function columns(db: DatabaseSync) {
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`PRAGMA table_info("${name}")`).all()]));
  } finally {
    db.close();
  }
}

const samples = "test/fixtures/old-data";
it.each(readdirSync(samples).filter(name => name.endsWith(".sql")))("升级旧库 %s，逐会话解码并续聊", async name => {
  const home = tempHome();
  const files = paths(home);
  mkdirSync(files.data);
  const driver = new FakeRuntime();
  const db = new DatabaseSync(files.database);
  let attachmentId: string;
  try {
    db.exec(readFileSync(join(samples, name), "utf8").replaceAll("/sample", home.replaceAll("'", "''")));
    const device = db.prepare("SELECT json_extract(payload, '$.deviceId') AS id FROM scratch_projects").get()!;
    writeFileSync(join(home, "device-id"), String(device.id), { mode: 0o600 });
    for (const { payload } of db.prepare("SELECT payload FROM runs").all()) driver.started.push(JSON.parse(String(payload)).nativeSessionId);
    const pending = db.prepare("SELECT id FROM items WHERE status='pending' AND json_extract(payload,'$.type')='approval'");
    expect(pending.all()).toHaveLength(1);
    // SQL 只存附件索引，按样本上传内容还原文件。
    attachmentId = String(db.prepare("SELECT id FROM attachments").get()!.id);
    const dir = join(files.data, "attachments", attachmentId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "list.txt"), "book");
  } finally {
    db.close();
  }
  writePrivateJson(files.config, { projects: [{ id: "work", path: home }], instructions: { base: false } });
  const daemon = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => daemon.close());
  expect(columns(new DatabaseSync(files.database))).toEqual(columns(openDatabase(":memory:")));

  // Client 收到的每个响应都经过协议 decodeMessage。
  const client = await Client.connect(files.socket);
  onTestFinished(() => client.close());
  expect(await client.request({ type: "ReadAttachment", attachmentId, offset: 0 })).toMatchObject({ data: "Ym9vaw==" });
  const { sessions } = await client.request({ type: "ListSessions" });
  expect(sessions).toHaveLength(5);
  expect(sessions.some(s => s.topicOf)).toBe(true);
  const snaps = await Promise.all(sessions.map(s => client.request({ type: "GetSnapshot", sessionId: s.id })));
  const items = snaps.flatMap(s => s.items);
  expect(items.map(i => i.type)).toEqual(expect.arrayContaining(["approval", "delegation"]));
  // 界面打开旧对话时从头重放事件，问答正文都要在。
  for (const [text, topic] of [["整理借阅记录", false], ["讨论借阅期限", true]] as const) {
    const session = sessions.find(s => topic ? s.topicOf : s.title === text)!;
    const { cursor } = snaps[sessions.indexOf(session)]!;
    const stream = await subscribe(client, session.id, 0);
    stream.credit(cursor);
    const events = [];
    while (events.length < cursor) events.push(await stream.event());
    const messages = events.flatMap(e => e.type === "ItemAdded" || e.type === "ItemUpdated" ? [e.item] : []);
    expect(messages).toContainEqual(expect.objectContaining({ type: "userMessage", text }));
    expect(messages).toContainEqual(expect.objectContaining({ type: "agentMessage", text: expect.stringContaining(text) }));
  }
  const sessionId = sessions.find(s => s.title === "整理借阅记录")!.id;
  const { matches } = await client.request({ type: "SearchMessages", query: "整理借阅记录", limit: 10 });
  expect(matches).toMatchObject([{ sessionId, role: "assistant" }, { sessionId, role: "user" }]);
  const before = driver.started.length;
  const turn = await client.request({ type: "SendTurn", sessionId, text: "继续整理" });
  await vi.waitFor(async () => {
    const snap = await client.request({ type: "GetSnapshot", sessionId });
    expect(snap.entities.at(-1)).toMatchObject({ type: "Turn", id: turn.id, status: "completed" });
  });
  // 续接原来的原生会话，上下文才不会丢。
  const run = snaps.flatMap(s => s.entities).find(e => e.type === "Run" && e.sessionId === sessionId);
  expect(run).toMatchObject({ nativeSessionId: driver.resumed[0] });
  expect(driver.resumed).toHaveLength(1);
  expect(driver.started).toHaveLength(before);
});
