import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { applyItemDelta } from "@tenonade/protocol";
import { encodeFrame } from "../src/wire.js";
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startDaemon } from "../src/api/server.js";
import { useCli } from "./cli.js";
import { taskText } from "./fixtures/task.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { remotePair } from "./remote-pair.js";
import { launch, sparePort, subscribe } from "./socket.js";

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
  first.credit(6);
  for (let i = 0; i < 6; i++) events.push(await first.event());
  expect(events.at(-1)).toMatchObject({ type: "ItemDelta", field: "text", delta: send.text });
  client.close();

  const next = await connect();
  expect(await next.request(send, "send-once")).toEqual(turn);
  expect(driver.turns).toHaveLength(1);
  const stream = await subscribe(next, sessionId, events.at(-1)!.seq);
  stream.credit(3);
  events.push(await stream.event(), await stream.event(), await stream.event());
  expect(events.map(e => e.type)).toEqual([
    "SessionCreated", "RunStarted", "SessionUpdated", "TurnStarted", "ItemAdded", "ItemAdded", "ItemDelta", "ItemUpdated", "UsageUpdated", "TurnEnded",
  ]);
  expect(events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(events.every(event => event.sessionId === sessionId)).toBe(true);
  await next.request({ type: "Unsubscribe", streamId: stream.streamId });
  expect(await stream.next()).toEqual({ type: "StreamEnd", streamId: stream.streamId });
  for (const cursor of [0, 5, 10]) {
    expect(await next.request({ type: "Subscribe", sessionId, cursor })).toMatchObject({ type: "Subscribed", highWater: 10 });
  }
  await expect(next.request({ type: "Subscribe", sessionId, cursor: 11 })).rejects.toMatchObject({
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
  stream.credit(5008);
  for (;;) {
    const event = await stream.event();
    seqs.push(event.seq);
    if (event.type === "TurnEnded") break;
  }
  expect(seqs).toEqual(Array.from({ length: 5008 }, (_, index) => index + 1));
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

it("CLI 预览、链接安装、启停、查看、运行动作和移除插件", async () => {
  const { home } = await launch();
  const cli = useCli(home);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { err.mockRestore(); });
  const dir = "test/fixtures/plugins/probe";
  const preview = await cli("plugin", "inspect", dir);
  expect(preview.manifest.id).toBe("probe");
  expect(await cli("plugin", "install", dir, "--link", "--yes")).toMatchObject({ status: "disabled" });
  expect(JSON.parse(err.mock.calls[0]![0])).toEqual(preview);
  expect(lstatSync(join(home, "plugins/probe")).isSymbolicLink()).toBe(true);
  expect(await cli("plugin", "enable", "probe")).toMatchObject({ status: "running" });
  expect(await cli("plugin", "list")).toMatchObject({ plugins: [{ status: "running" }] });
  expect(await cli("plugin", "run", "probe", "echo", "--values", '{"text":"你好"}')).toMatchObject({ text: "你好" });
  expect(await cli("plugin", "disable", "probe")).toMatchObject({ status: "disabled" });
  expect(await cli("plugin", "remove", "probe")).toEqual({ type: "Ok" });
  expect(await cli("plugin", "list")).toEqual({ type: "PluginList", plugins: [] });
});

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

it("局域网默认关闭，CLI 热切换端口和监听，离线配置也保留项目", async () => {
  const { home, files, client, daemon } = await launch();
  const cli = useCli(home);
  expect(await cli("lan", "status")).toEqual({ enabled: false, port: 43127 });
  expect(existsSync(files.hostKey)).toBe(false);
  await expect(cli("pair")).rejects.toMatchObject({ detail: { code: "LanDisabled" } });
  expect((await cli("clients", "list")).clients).toEqual([]);
  await expect(cli("lan", "enable", "--port", "65536")).rejects.toThrow("port");
  const first = await sparePort();
  expect(await cli("lan", "enable", "--port", String(first))).toEqual({ enabled: true, port: first });
  const port = await sparePort();
  expect(await cli("lan", "enable", "--port", String(port))).toEqual({ enabled: true, port });
  expect(await client.request({ type: "GetLanStatus" })).toMatchObject({ enabled: true, port });
  expect(await cli("lan", "disable")).toEqual({ enabled: false, port });
  expect(await cli("lan", "enable")).toEqual({ enabled: true, port });
  await daemon.close();
  expect(await cli("lan", "status")).toEqual({ enabled: true, port });
  expect(await cli("lan", "disable")).toEqual({ enabled: false, port });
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
  expect(await stream.event()).toMatchObject({ type: "SessionUpdated", session: { title: "approve", titleSource: "prompt" } });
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

it("CLI 按整份配置创建、沿用、替换和清空，拒绝未声明的权限与模型", async () => {
  const { home, client, runtime } = await launch();
  const cli = useCli(home);
  const session = await cli("session", "create", "--project", "work", "--runtime", runtime.id,
    "--model", "demo", "--option", "effort=high", "--option", "fast=false", "--permission-mode", "auto", "--plan");
  expect((await cli("runtime", "list")).runtimes).toMatchObject([
    { id: runtime.id, discoveryStatus: "ready", models: [{ id: "demo" }] },
  ]);
  expect(session.config).toEqual({
    modelId: "demo", options: { effort: "high", fast: false }, permissionMode: "auto", planMode: true,
  });
  const first = await cli("send", session.id, "one");
  expect(first.config).toEqual(session.config);
  const stream = await subscribe(client, session.id, 2);
  stream.credit(2);
  expect(await stream.event()).toMatchObject({ type: "SessionUpdated", session: { title: "one", config: session.config } });
  expect(await stream.event()).toMatchObject({ type: "TurnStarted", turn: first });
  await expect(cli("send", session.id, "fail", "--permission-mode", "full-access")).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "permissionModes", permissionMode: "full-access", runtimeId: runtime.id },
  });
  for (const args of [["--model", "missing"], ["--model", "demo", "--option", "fast=typo"]]) {
    await expect(cli("send", session.id, "fail", ...args)).rejects.toMatchObject({ detail: { code: "InvalidSessionConfig" } });
  }
  expect((await cli("session", "list")).sessions[0].config).toEqual(session.config);
  expect((await cli("send", session.id, "two", "--permission-mode", "approval-required", "--no-plan")).config)
    .toEqual({ permissionMode: "approval-required", planMode: false });
  expect((await cli("send", session.id, "three", "--reset-config")).config).toEqual({});
  const snapshot = await client.request({ type: "GetSnapshot", sessionId: session.id });
  expect(snapshot.entities[0]).toMatchObject({ config: {} });
  expect(snapshot.entities.filter(entity => entity.type === "Turn").map(turn => turn.config))
    .toEqual([session.config, { permissionMode: "approval-required", planMode: false }, {}]);
});

it("CLI 支持多选加自由输入，校验选项和题目归属", async () => {
  const { home, create, client, driver } = await launch();
  const cli = useCli(home);
  const { id: sessionId } = await create();
  await cli("send", sessionId, "multi");
  const item = (await client.request({ type: "GetSnapshot", sessionId })).items.at(-1)!;
  expect(item).toMatchObject({ type: "question", status: "pending", multiSelect: true, allowFreeText: true });
  await expect(cli("answer", item.id, "--select", "no")).rejects.toMatchObject({ detail: { code: "InvalidAnswer" } });
  expect(await cli("answer", item.id, "--select", "1", "--select", "2", "--text", "more")).toEqual({ type: "Ok" });
  expect(driver.replies).toEqual(["a, b, more"]);
  expect((await client.request({ type: "GetSnapshot", sessionId })).items.find(i => i.id === item.id))
    .toMatchObject({ status: "answered", answer: { selected: ["1", "2"], text: "more" } });
});

it("后台命令里的密文在后面几轮结束后仍然屏蔽", async () => {
  const { create, client, driver } = await launch();
  const start = vi.spyOn(driver, "startSession");
  const { id: sessionId } = await create();
  const snap = () => client.request({ type: "GetSnapshot", sessionId });
  const ended = (count: number) => vi.waitFor(async () =>
    expect((await snap()).entities.filter(e => e.type === "Turn" && e.status === "completed")).toHaveLength(count));
  const value = "private-" + randomUUID();
  await client.request({ type: "SendTurn", sessionId, text: "secret" });
  const item = await vi.waitFor(async () => {
    const found = (await snap()).items.find(i => i.type === "question");
    expect(found).toBeDefined();
    return found!;
  });
  await client.request({ type: "AnswerQuestion", sessionId, questionId: item.id, answer: { selected: [], text: value } });
  await ended(1);
  const native = await start.mock.results[0]!.value;
  const command = "deploy --token " + value;
  Object.assign(native, { background: true, backgroundTasks: [{ id: "job", kind: "command", name: command, command, startedAt: 1, stoppable: false }] });
  native.onBackgroundChange();
  await client.request({ type: "SendTurn", sessionId, text: "hello" });
  await ended(2);
  const state = await snap();
  expect(state.entities.find(e => e.type === "Session")).toMatchObject({ backgroundTasks: [{ command: "deploy --token [redacted]" }] });
  expect(JSON.stringify(state)).not.toContain(value);
});

it("密文只从 stdin 进入回调，CLI、工具回显、事件、SQLite 与 WAL 都不含答案", async () => {
  const { home, create, client, driver, files } = await launch();
  const cli = useCli(home);
  const { id: sessionId } = await create();
  await cli("send", sessionId, "secret");
  const item = (await client.request({ type: "GetSnapshot", sessionId })).items.at(-1)!;
  expect(item).toMatchObject({ type: "question", secret: true });
  const value = "private-凭据-" + randomUUID();
  await expect(cli("answer", item.id, "--text", value)).rejects.toThrow("stdin");
  const input = Readable.from([value + "\n"]);
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as typeof process.stdin);
  try {
    expect(await cli("answer", item.id, "--stdin")).toEqual({ type: "Ok" });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(value);
  } finally {
    stdin.mockRestore();
  }
  expect(driver.replies).toEqual([value]);
  const state = await client.request({ type: "GetSnapshot", sessionId });
  const answered = state.items.find(i => i.id === item.id);
  expect(answered).toMatchObject({ status: "answered" });
  expect(answered).not.toHaveProperty("answer");
  expect(JSON.stringify(state)).not.toContain(value);
  expect(await client.request({ type: "SearchMessages", query: value, limit: 1 })).toMatchObject({ matches: [] });
  const stream = await subscribe(client, sessionId, 0);
  stream.credit(state.cursor);
  for (let i = 0; i < state.cursor; i++) expect(JSON.stringify(await stream.event())).not.toContain(value);
  for (const path of [files.database, files.database + "-wal"]) expect(readFileSync(path).includes(value)).toBe(false);
});

it("包含转义和 Unicode 的超长文本按整帧分段，断点续传直达终态", async () => {
  const { client, create, connect } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "huge" });
  const first = await subscribe(client, sessionId, 5);
  first.credit(2);
  const start = await first.event();
  const delta = await first.event();
  if (start.type !== "ItemAdded" || delta.type !== "ItemDelta") throw new Error("Expected text");
  let current = applyItemDelta(start.item, delta);
  client.close();
  const next = await connect();
  const rest = await subscribe(next, sessionId, delta.seq);
  let terminal = 0;
  rest.credit(20);
  for (;;) {
    const event = await rest.event();
    if (event.type === "TurnEnded") break;
    if (event.type !== "ItemDelta") continue;
    expect(event.delta.isWellFormed()).toBe(true);
    expect(Buffer.byteLength(encodeFrame({ type: "StreamData", streamId: rest.streamId, event }))).toBeLessThanOrEqual(1048576);
    if (event.endStatus) terminal++;
    current = applyItemDelta(current, event);
  }
  expect(terminal).toBe(1);
  expect(current).toEqual({ ...start.item, text: '🦊中文\n"\\'.repeat(150_000), status: "completed", endedAt: expect.any(Number) });
}, 15_000);
it("CLI 委派省略授权时发送 false，只有明确开启才允许子会话继续委派", async () => {
  const { home, create, runtime, client } = await launch();
  const { id } = await create();
  const cli = useCli(home);
  const args = ["delegate", "--from", id, "--runtime", runtime.id, "--task", "check", "--id", "a"];
  const delegated = await cli(...args);
  expect(delegated).toMatchObject({ canDelegate: false, permissionMode: "auto" });
  expect((await client.request({ type: "GetSnapshot", sessionId: delegated.childSessionId })).entities[0])
    .toMatchObject({ canDelegate: false });
  expect((await cli(...args, "--can-delegate", "false")).childSessionId).toBe(delegated.childSessionId);
  await expect(cli(...args, "--can-delegate", "true")).rejects.toMatchObject({ detail: { code: "DelegationConflict" } });
  expect(await cli("delegate", "--from", id, "--runtime", runtime.id, "--task", "check", "--can-delegate", "true"))
    .toMatchObject({ canDelegate: true });
});

it("CLI 委派从标准输入保留原文，按 ID 重试、查树与取消，两级开关分别生效", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.sessionMcp = true;
  const { home, create, runtime } = await launch(driver);
  const { id } = await create();
  const cli = useCli(home);
  expect(await cli("delegation", "status")).toEqual({ type: "GlobalDelegationTools", enabled: true, requireApproval: false });
  expect(await cli("delegation", "approval", "on")).toEqual({ type: "GlobalDelegationTools", enabled: true, requireApproval: true });
  await cli("delegation", "approval", "off");
  await cli("delegation", "tools", "off");
  const tools = async () => (await cli("injections", id)).items.filter((i: { kind: string }) => i.kind === "mcpTool");
  expect(await tools()).toEqual([]);
  const args = ["delegate", "--can-delegate", "false", "--from", id, "--runtime", runtime.id, "--project", "work", "--id", "id",
    "--notify", "none", "--model", "demo", "--option", "effort=high", "--permission-mode", "approval-required"];
  const payload = "逐字保留\n  task 🦊 \n";
  const input = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([payload]) as NodeJS.ReadStream & { fd: 0 });
  const result = await cli(...args, "--stdin");
  input.mockRestore();
  expect(result).toMatchObject({ type: "Delegation", id: "id", permissionMode: "approval-required" });
  expect(taskText(driver.turns[0]!.text)).toBe(payload);
  expect(driver.turns[0]).toMatchObject({ config: { modelId: "demo", options: { effort: "high" } } });
  expect((await cli(...args, "--task", payload)).childSessionId).toBe(result.childSessionId);
  expect(driver.turns).toHaveLength(1);
  expect((await cli("delegation", "tree", id)).delegations).toMatchObject([{ id: "id", revision: 1 }]);
  await cli("send", result.childSessionId, "wait");
  expect(await cli("delegation", "cancel", id, "id")).toEqual({ type: "Ok" });
  expect(await cli("session", "cancel", id)).toEqual({ type: "Ok" });
  expect(result.canDelegate).toBe(false);
  await expect(cli("delegate", "--from", result.childSessionId, "--runtime", runtime.id, "--can-delegate", "true",
    "--task", "blocked")).rejects.toMatchObject({ detail: { code: "DelegationNotAllowed" } });
  expect(await cli("delegation", "tools", "on")).toEqual({ type: "GlobalDelegationTools", enabled: true, requireApproval: false });
  expect(await cli("delegation", "tools", "off", "--session", id)).toMatchObject({ delegationToolsEnabled: false });
  expect(await tools()).toEqual([]);
});

it("CLI 可创建无人值守会话，关闭后新审批等待人工回答", async () => {
  const { home, runtime, client, driver } = await launch();
  const cli = useCli(home);
  const session = await cli("session", "create", "--project", "work", "--runtime", runtime.id, "--unattended",
    "--can-delegate", "false");
  expect(session).toMatchObject({ unattended: true, canDelegate: false });
  expect(await cli("session", "unattended", session.id, "off")).toMatchObject({ unattended: false });
  await cli("send", session.id, "approve");
  const snapshot = () => client.request({ type: "GetSnapshot", sessionId: session.id });
  expect((await snapshot()).items.find(i => i.type === "approval")).toMatchObject({ status: "pending" });
  await cli("session", "unattended", session.id, "on");
  expect(driver.replies).toEqual(["allowOnce"]);
});

it("CLI 省略项目创建独立工作区并在在线项目列表显示", async () => {
  const { home, runtime } = await launch();
  const cli = useCli(home);
  const session = await cli("session", "create", "--runtime", runtime.id, "--no-delegation-tools");
  expect((await cli("project", "list")).projects.at(-1)).toMatchObject({ id: session.projectId, kind: "scratch" });
  expect((await cli("injections", session.id)).sessionDelegationTools).toBe(false);
});

it("CLI 只从 stdin 配对，双向开关独立，跨机派发默认不拉取、不继续委派", async () => {
  const { a, targetHome, driver, invitation, peerId, head, sessionId, runtimeId, online } = await remotePair();
  const cli = useCli(a.home);
  const source = (await cli("peer", "identity")).peerId;
  expect(source).toBe(a.identity.peerId);
  const input = Readable.from([JSON.stringify({ link: invitation }) + "\n"]);
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as typeof process.stdin);
  try {
    const paired = await cli("peer", "pair", "--stdin");
    expect(paired).toMatchObject({ peerId, outboundEnabled: true, state: "connecting" });
    expect(JSON.stringify(paired)).not.toContain(invitation);
  } finally {
    stdin.mockRestore();
  }
  const targets = () => cli("delegation", "targets", "--from", sessionId, "--peer", peerId);
  await cli("peer", "disable", "--", peerId);
  expect((await targets()).targets).toEqual([]);
  vi.stubEnv("TENON_HOME", targetHome);
  const grant = (...args: string[]) => cli("peer", "grant", ...args, "--", source);
  expect(await grant()).toMatchObject({ enabled: true, access: "full" });
  await grant("--enabled", "false");
  await grant("--project", "other", "--access", "read-only");
  expect(await grant("--project", "match", "--access", "collaborate")).toMatchObject({ enabled: false });
  expect(await grant("--access", "full")).toMatchObject({ enabled: false, projectOverrides: [
    { projectId: "other", access: "read-only" }, { projectId: "match", access: "collaborate" },
  ] });
  await grant("--enabled", "true");
  vi.stubEnv("TENON_HOME", a.home);
  await cli("peer", "enable", "--", peerId);
  await online();
  expect((await cli("peer", "list")).peers).toMatchObject([{ peerId, state: "online" }]);
  const requests = vi.spyOn(a.daemon.peers, "request");
  expect((await targets()).targets).toMatchObject([
    { projectId: "match", access: "collaborate", runtime: { id: runtimeId } },
    { projectId: "other", access: "read-only" },
  ]);
  expect(requests.mock.calls[0]![1]).not.toHaveProperty("base");
  await expect(cli("delegate", "--from", sessionId, "--runtime", runtimeId, "--peer", peerId, "--branch", "missing",
    "--task", "test")).rejects.toMatchObject({ detail: { code: "RemoteBranchMissing", message: expect.stringContaining("--fetch") } });
  const args = ["delegate", "--from", sessionId, "--runtime", runtimeId, "--peer", peerId, "--id", "cli",
    "--commit", head, "--task", "wait", "--notify", "none"];
  const first = await cli(...args);
  expect(first).toMatchObject({ canDelegate: false, base: { type: "Commit", value: head }, projectId: "match" });
  expect(requests.mock.calls.find(([, c]) => c.type === "AcceptRemoteDelegation")![1])
    .toMatchObject({ fetch: false, canDelegate: false });
  expect(await cli(...args)).toEqual(first);
  expect(driver.turns).toHaveLength(1);
  expect((await cli("delegation", "tree", sessionId)).delegations).toMatchObject([{ id: "cli", state: "running" }]);
  await cli("delegation", "cancel", sessionId, "cli");
  await vi.waitFor(async () => expect((await cli("delegation", "tree", sessionId)).delegations[0].state).toBe("cancelled"));
  const branch = await cli("delegate", "--from", sessionId, "--runtime", runtimeId, "--peer", peerId, "--id", "branch",
    "--branch", "main", "--task", "test", "--notify", "none", "--fetch", "--can-delegate", "true");
  expect(branch).toMatchObject({ canDelegate: true, base: { type: "Branch", value: "main", resolvedCommit: head } });
  expect(requests.mock.calls.findLast(([, c]) => c.type === "AcceptRemoteDelegation")![1]).toMatchObject({ fetch: true });
  await cli("peer", "disable", "--", peerId);
  expect((await targets()).targets).toEqual([]);
  await cli("peer", "forget", "--", peerId);
  expect((await cli("peer", "list")).peers).toEqual([]);
  vi.stubEnv("TENON_HOME", targetHome);
  expect(await grant("--enabled", "false")).toMatchObject({ enabled: false });
}, 10000);
