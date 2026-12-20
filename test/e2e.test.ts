import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startDaemon } from "../src/api/server.js";
import { program } from "../src/cli/commands.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch, subscribe } from "./socket.js";

it("跨越回放水位与断线窗口，按 cursor 重连后不丢不重", async () => {
  const { driver, files, create, client, connect, home, runtime } = await launch();
  expect(statSync(files.run).mode & 0o777).toBe(0o700);
  expect(statSync(files.socket).mode & 0o777).toBe(0o600);
  expect(statSync(files.database).mode & 0o777).toBe(0o600);
  expect(runtime.capabilities).toEqual(driver.capabilities);
  expect((await client.request({ type: "ListProjects" })).projects).toMatchObject([{ id: "work", path: home }]);
  const { id: sessionId } = await create();
  const first = await subscribe(client, sessionId, 0);
  const received = vi.fn();
  client.on("stream", received);
  await client.request({ type: "ListSessions" });
  expect(received).not.toHaveBeenCalled();
  first.credit(1);
  const events = [await first.event()];
  const send = { type: "SendTurn", sessionId, text: "中文🦊" } as const;
  const turn = await client.request(send, "send-once");
  expect(received).toHaveBeenCalledTimes(1);
  first.credit(5);
  for (let i = 0; i < 5; i++) events.push(await first.event());
  expect(events.at(-1)).toMatchObject({ type: "ItemDelta", field: "text", delta: send.text });
  client.close();

  const next = await connect();
  expect(await next.request(send, "send-once")).toEqual(turn);
  expect(driver.turns).toHaveLength(1);
  const stream = await subscribe(next, sessionId, events.at(-1)!.seq);
  stream.credit(3);
  events.push(await stream.event(), await stream.event(), await stream.event());
  expect(events.map(e => e.type)).toEqual([
    "SessionCreated", "RunStarted", "TurnStarted", "ItemAdded", "ItemAdded", "ItemDelta", "ItemUpdated", "UsageUpdated", "TurnEnded",
  ]);
  expect(events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(events.every(event => event.sessionId === sessionId)).toBe(true);
  await next.request({ type: "Unsubscribe", streamId: stream.streamId });
  expect(await stream.next()).toEqual({ type: "StreamEnd", streamId: stream.streamId });
  await expect(next.request({ type: "Subscribe", sessionId, cursor: 10 })).rejects.toMatchObject({
    detail: { code: "InvalidCursor" },
  });
});

it("积压超过 5000 条，获取同一水位的快照后从下一条继续", async () => {
  const { client, create } = await launch();
  const { id: sessionId } = await create();
  const slow = await subscribe(client, sessionId, 0);
  await client.request({ type: "SendTurn", sessionId, text: "burst" });
  slow.credit(1);
  const marker = await slow.event();
  expect(marker).toMatchObject({ type: "SnapshotRequired", sessionId });
  expect(marker.seq).toBeGreaterThan(5000);
  expect((await slow.next()).type).toBe("StreamEnd");
  const snapshot = await client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.cursor).toBe(marker.seq);
  expect(snapshot.entities.map(entity => entity.type)).toEqual(["Session", "Run", "Turn"]);
  expect(snapshot.entities.at(-1)).toMatchObject({ type: "Turn", status: "completed" });
  expect(snapshot.items).toHaveLength(2);
  expect(snapshot.items.find(e => e.type === "agentMessage")?.text).toHaveLength(5001);
  expect(snapshot.usage).toMatchObject({ inputTokens: 3, outputTokens: 7 });

  const again = await subscribe(client, sessionId, snapshot.cursor);
  again.credit(1);
  await client.request({ type: "SendTurn", sessionId, text: "next" });
  expect(await again.event()).toMatchObject({ type: "TurnStarted", seq: snapshot.cursor + 1 });
}, 20_000);

it("紧凑快照也超过 1 MiB 时按额度回放完整日志，避免反复索要快照", async () => {
  const { client, create } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "large-tools" });
  await expect(client.request({ type: "GetSnapshot", sessionId })).rejects.toMatchObject({
    detail: { code: "FrameTooLarge" },
  });
  const stream = await subscribe(client, sessionId, 0);
  const seqs: number[] = [];
  stream.credit(5007);
  for (;;) {
    const event = await stream.event();
    seqs.push(event.seq);
    if (event.type === "TurnEnded") break;
  }
  expect(seqs).toEqual(Array.from({ length: 5007 }, (_, index) => index + 1));
}, 20_000);

it("重启后保留历史和幂等记录，下一轮用原生 ID 启动新 Run", async () => {
  const { driver, client, create, daemon, connect, home } = await launch();
  const { id: sessionId } = await create();
  const command = { type: "SendTurn", sessionId, text: "hello" } as const;
  const turn = await client.request(command, "first");
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(await next.request(command, "first")).toEqual(turn);
  const after = await next.request({ ...command, text: "again" });
  expect(after.runId).not.toBe(turn.runId);
  expect(driver.resumed).toEqual(driver.started);
  expect(driver.turns).toHaveLength(2);
  const snapshot = await next.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.entities.filter(e => e.type === "Run")).toHaveLength(2);
  expect(snapshot.entities.filter(e => e.type === "Run" && e.status === "completed")).toHaveLength(1);
});

it("未声明 resume 时拒绝续接，不新建原生会话", async () => {
  const { driver, create, daemon, connect, home, runtime } = await launch();
  const { id: sessionId } = await create();
  await daemon.close();
  driver.capabilities.resume = false;
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  await expect(next.request({ type: "SendTurn", sessionId, text: "again" })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "resume", runtimeId: runtime.id },
  });
  expect(driver.started).toHaveLength(1);
  expect(driver.resumed).toHaveLength(0);
});

it("未开启审批能力时向客户端返回 UnsupportedCapability", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.permissionRequest = false;
  const { client, create, runtime } = await launch(driver);
  const { id: sessionId } = await create();
  await expect(client.request({ type: "DecideApproval", sessionId, approvalId: "a", decision: "allowOnce" }))
    .rejects.toMatchObject({
      detail: { type: "UnsupportedCapability", runtimeId: runtime.id, capability: "permissionRequest" },
    });
  expect(driver.replies).toEqual([]);
});

it("客户端重连后可看到待审批项，不能跨会话或在取消后批准", async () => {
  const { client, create, connect, driver } = await launch();
  const { id: sessionId } = await create();
  const other = await create();
  const turn = await client.request({ type: "SendTurn", sessionId, text: "approve" });
  client.close();
  const next = await connect();
  const snapshot = await next.request({ type: "GetSnapshot", sessionId });
  const pending = snapshot.items.at(-1);
  if (pending?.type !== "approval") throw new Error("Expected approval");
  const decision = {
    type: "DecideApproval", sessionId, approvalId: pending.id, decision: "allowOnce",
  } as const;
  await expect(next.request({ ...decision, sessionId: other.id })).rejects.toMatchObject({
    detail: { code: "NotPending" },
  });
  const stream = await subscribe(next, sessionId, snapshot.cursor);
  stream.credit(3);
  await next.request({ type: "CancelTurn", sessionId, turnId: turn.id });
  expect(await stream.event()).toMatchObject({ type: "ItemUpdated", item: { type: "approval", status: "expired" } });
  expect(await stream.event()).toMatchObject({ type: "ItemUpdated", item: { type: "tool", status: "cancelled" } });
  expect(await stream.event()).toMatchObject({ type: "TurnEnded", turnId: turn.id, status: "cancelled" });
  await expect(next.request(decision)).rejects.toMatchObject({ detail: { code: "NotPending" } });
  expect(driver.replies).toEqual([]);
});

function useCli(home: string) {
  vi.stubEnv("TENON_HOME", home);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => {
    vi.unstubAllEnvs();
    log.mockRestore();
  });
  return async (...args: string[]) => {
    log.mockClear();
    await program().parseAsync(args, { from: "user" });
    return JSON.parse(log.mock.calls[0]![0]);
  };
}

it("CLI 可离线登记项目，重复路径只登记一次，无效目录不改配置", async () => {
  const path = tempHome();
  const home = join(path, "home");
  const cli = useCli(home);
  expect((await cli("project", "list")).projects).toEqual([]);
  const project = await cli("project", "add", relative(process.cwd(), path));
  expect(project).toMatchObject({ type: "Project", id: path, path });
  expect(await cli("project", "add", path)).toEqual(project);
  const file = join(home, "config.json");
  await expect(cli("project", "add", file)).rejects.toThrow("Not a directory");
  await expect(cli("project", "add", join(home, "missing"))).rejects.toThrow("ENOENT");
  expect((await cli("project", "list")).projects).toEqual([project]);
  writeFileSync(file, "invalid");
  await expect(cli("project", "add", home)).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("invalid");
});

it("CLI 保留已有配置，运行中同一连接能立即列出并使用新增项目", async () => {
  const { home, files, client, runtime } = await launch();
  const cli = useCli(home);
  const existing = { id: "work", name: "Existing", path: home };
  writeFileSync(files.config, JSON.stringify({ projects: [existing], other: true }));
  expect(await cli("project", "add", home)).toMatchObject(existing);
  expect((await client.request({ type: "ListProjects" })).projects).toMatchObject([existing]);
  const path = tempHome();
  const added = await cli("project", "add", path);
  expect(JSON.parse(readFileSync(files.config, "utf8"))).toEqual({ projects: [existing, path], other: true });
  const listed = await client.request({ type: "ListProjects" });
  expect(listed).toEqual(await cli("project", "list"));
  expect(listed.projects).toMatchObject([existing, added]);
  expect(await client.request({ type: "CreateSession", projectId: added.id, runtimeId: runtime.id }))
    .toMatchObject({ projectId: path });
});

it("局域网默认关闭，CLI 保留项目和端口，运行状态只随重启改变", async () => {
  const { home, files, client } = await launch();
  const cli = useCli(home);
  expect(await cli("lan", "status")).toEqual({ enabled: false, port: 43127 });
  expect(existsSync(files.hostKey)).toBe(false);
  await expect(cli("pair")).rejects.toMatchObject({ detail: { code: "LanDisabled" } });
  expect((await cli("clients", "list")).clients).toEqual([]);
  await expect(cli("lan", "enable", "--port", "65536")).rejects.toThrow("port");
  expect(await cli("lan", "enable", "--port", "43210")).toMatchObject({ enabled: true, port: 43210 });
  expect(await client.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false });
  expect(await cli("lan", "disable")).toMatchObject({ enabled: false, port: 43210 });
  expect(await cli("lan", "enable")).toMatchObject({ enabled: true, port: 43210 });
  expect((await cli("project", "list")).projects).toMatchObject([{ id: "work", path: home }]);
});

it("CLI 经 socket 创建、列出、发送并按 approvalId 审批", async () => {
  const { home, client, runtime, driver } = await launch();
  const cli = useCli(home);
  const session = await cli("session", "create", "--project", "work", "--runtime", runtime.id);
  expect((await cli("session", "list")).sessions).toEqual([session]);
  const stream = await subscribe(client, session.id, 2);
  stream.credit(10);
  expect(await cli("send", session.id, "approve")).toMatchObject({ type: "Turn" });
  expect((await stream.event()).type).toBe("TurnStarted");
  expect(await stream.event()).toMatchObject({ type: "ItemAdded", item: { type: "userMessage", text: "approve" } });
  expect(await stream.event()).toMatchObject({ type: "ItemAdded", item: { type: "tool" } });
  const request = await stream.event();
  if (request.type !== "ItemAdded" || request.item.type !== "approval") throw new Error("Expected approval");
  const { id } = request.item;
  expect(driver.replies).toEqual([]);
  await expect(cli("approve", id, "allowAlways")).rejects.toMatchObject({ detail: { code: "InvalidAnswer" } });
  expect(await cli("approve", id, "deny")).toEqual({ type: "Ok" });
  expect(await stream.event()).toMatchObject({ type: "ItemUpdated", item: { type: "approval", decision: "deny" } });
  expect(await stream.event()).toMatchObject({ type: "ItemUpdated", item: { type: "tool", status: "failed" } });
  expect(driver.replies).toEqual(["deny"]);
});
