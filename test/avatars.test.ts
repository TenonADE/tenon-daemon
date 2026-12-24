import { hash } from "node:crypto";
import type { AvatarUpdate, Session } from "@tenonade/protocol";
import { expect, it, onTestFinished } from "vitest";
import { Client } from "../src/api/client.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { decodeAvatar } from "../src/storage/avatars.js";
import { Store } from "../src/storage/store.js";
import { bossPlugin } from "./helpers.js";
import { launch } from "./socket.js";

const code = (code: string) => ({ detail: { code } });

/** 只有文件头的图片，用 tail 区分内容。 */
function png(width = 32, height = width, tail = "") {
  const head = Buffer.from("89504e470d0a1a0a0000000d49484452" + "00".repeat(8), "hex");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.from(tail)]);
}

function jpeg(width: number, height = width) {
  // 帧头前先放一段 APP0 和一段 DHT。
  const bytes = Buffer.from("ffd8" + "ffe000040000" + "ffc400040000" + "ffc2000b08" + "00000000" + "0101110000", "hex");
  bytes.writeUInt16BE(height, 19);
  bytes.writeUInt16BE(width, 21);
  return bytes;
}

function webp(kind: "VP8 " | "VP8L" | "VP8X", width: number, height = width) {
  const bytes = Buffer.alloc(40);
  bytes.write("RIFF", 0, "latin1");
  bytes.write("WEBP" + kind, 8, "latin1");
  if (kind === "VP8X") {
    bytes.writeUIntLE(width - 1, 24, 3);
    bytes.writeUIntLE(height - 1, 27, 3);
  } else if (kind === "VP8L") {
    bytes.writeUInt8(0x2f, 20);
    bytes.writeUInt32LE((width - 1) | (height - 1) << 14, 21);
  } else {
    bytes.write("9d012a", 23, "hex");
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
  }
  return bytes;
}

const upload = (bytes: Buffer): AvatarUpdate => ({ type: "image", data: bytes.toString("base64") });

async function setup() {
  const context = await launch();
  const { client, runtime, files } = context;
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const { id } = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const set = (avatar: AvatarUpdate | null, sessionId = id): Promise<Session> =>
    client.request({ type: "SetSuperAgentSettings", sessionId, avatar });
  const listed = async () => (await client.request({ type: "ListSessions" })).sessions.find(s => s.id === id)!.superAgentSettings;
  const read = (sessionId = id) => client.request({ type: "ReadAvatar", sessionId });
  const store = new Store(files.database);
  onTestFinished(() => store.close());
  return { ...context, id, set, listed, read, store };
}

it.each([
  ["image/png", png()], ["image/jpeg", jpeg(48)], ["image/webp", webp("VP8 ", 300)],
  ["image/webp", webp("VP8L", 300)], ["image/webp", webp("VP8X", 300)],
] as const)("接受正方形的 %s", (mimeType, bytes) => {
  expect(decodeAvatar(bytes.toString("base64"))).toEqual({ id: hash("sha256", bytes), mimeType, bytes });
});

it.each([
  ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'), "PNG, JPEG or WebP"],
  ["GIF", Buffer.from("GIF89a\x08\0\x08\0", "latin1"), "PNG, JPEG or WebP"],
  ["空文件", Buffer.alloc(0), "PNG, JPEG or WebP"],
  ["超过 64 KB", png(32, 32, "x".repeat(64 * 1024)), "64 KB"],
  ["宽高为 0", png(0), "square"],
  ["长方形 PNG", png(32, 31), "square"],
  ["长方形 JPEG", jpeg(32, 31), "square"],
  ["长方形 WebP", webp("VP8X", 300, 301), "square"],
  ["不完整的 PNG", png().subarray(0, 18), "incomplete"],
  ["不完整的 JPEG", jpeg(32).subarray(0, 15), "incomplete"],
])("拒绝%s", (_name, bytes, message) => {
  expect(() => decodeAvatar(bytes.toString("base64"))).toThrow(message);
});

it("内置形象原样返回，不检查名字，可以恢复默认，不影响其他设置", async () => {
  const { set, listed, read, client, id } = await setup();
  await client.request({ type: "SetSuperAgentSettings", sessionId: id, agentApproval: false });
  const avatar = { type: "builtin", name: "not-released-yet", color: "teal" } as const;
  expect((await set(avatar)).superAgentSettings).toEqual({ agentApproval: false, avatar });
  expect(await listed()).toEqual({ agentApproval: false, avatar });
  await expect(read()).rejects.toMatchObject(code("NotFound"));
  expect((await set(null)).superAgentSettings).toEqual({ agentApproval: false });
});

it("会话只带图片标识，图片单独读取，不合格的不替换原来的", async () => {
  const { set, listed, read, connect } = await setup();
  const watcher = await connect();
  const pushed = new Promise(resolve => { watcher.once("list", resolve); });
  await watcher.request({ type: "ListSessions", subscribe: true });
  const bytes = png();
  const avatar = { type: "image", id: hash("sha256", bytes) } as const;
  expect((await set(upload(bytes))).superAgentSettings).toEqual({ avatar });
  expect(await pushed).toBe("sessions");
  expect(await listed()).toEqual({ avatar });
  const data = { type: "AvatarData", id: avatar.id, mimeType: "image/png", data: bytes.toString("base64") };
  expect(await read()).toEqual(data);
  for (const bad of [png(32, 31), Buffer.from("<svg/>"), png(32, 32, "x".repeat(64 * 1024))]) {
    await expect(set(upload(bad))).rejects.toMatchObject(code("InvalidArguments"));
  }
  expect(await listed()).toEqual({ avatar });
  expect(await read()).toEqual(data);
});

it("换图片、换内置形象和恢复默认后不留旧图片，回执里也没有", async () => {
  const { set, read, store } = await setup();
  const db = store["db"];
  const saved = () => db.prepare("SELECT id FROM avatars").all().map(row => row.id);
  const [first, second] = [png(32, 32, "first image"), png(32, 32, "second image")];
  await set(upload(first));
  await set(upload(second));
  expect(saved()).toEqual([hash("sha256", second)]);
  await set({ type: "builtin", name: "fox" });
  expect(saved()).toEqual([]);
  await set(upload(first));
  await set(null);
  expect(saved()).toEqual([]);
  await expect(read()).rejects.toMatchObject(code("NotFound"));
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => String(row.name));
  for (const table of tables) {
    const text = JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all());
    for (const bytes of [first, second]) expect(text).not.toContain(bytes.toString("base64").slice(0, 40));
  }
});

it("只有用户能给总管设置头像，未协商时拒绝", async () => {
  const { set, create, files, id } = await setup();
  const { id: normal } = await create();
  const avatar = { type: "builtin", name: "fox" } as const;
  await expect(set(avatar, normal)).rejects.toMatchObject(code("Forbidden"));
  const agent = await Client.connect(files.socket, { sessionId: id });
  onTestFinished(() => agent.close());
  await expect(agent.request({ type: "SetSuperAgentSettings", sessionId: id, avatar })).rejects.toThrow();
  await expect(agent.request({ type: "ReadAvatar", sessionId: id })).rejects.toThrow();
  const old = { ...clientFeatures, sessionOrganization: false };
  for (const command of [{ type: "ReadAvatar", sessionId: id }, { type: "SetSuperAgentSettings", sessionId: id, avatar: null }] as const) {
    expect(() => requireFeatures(command, old)).toThrow("avatars");
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
  expect(() => requireFeatures({ type: "SetSuperAgentSettings", sessionId: id, agentApproval: true }, old)).not.toThrow();
});
