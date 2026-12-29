import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Delegate, Delegation, DelegationItem, PeerAccess, PeerTarget, Snapshot } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { Client } from "../../src/api/client.js";
import { paths } from "../../src/paths.js";
import { FakeRuntime } from "../fake-runtime.js";
import { direct, pair, real, type Machine } from "./pair.js";

async function until<T>(get: () => Promise<T>, matches: (value: T) => boolean, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await get();
    if (matches(value)) return value;
    if (Date.now() >= end) throw Error("等待超时 " + String(matches));
    await delay(100);
  }
}
const turns = (s: Snapshot) => s.entities.filter(e => e.type === "Turn");
const session = (s: Snapshot) => s.entities.find(e => e.type === "Session")!;
const last = (m: Machine, id: string) => m.snapshot(id).then(s => turns(s).at(-1));
const finished = (m: Machine, id: string) => until(() => last(m, id), t => t?.status === "completed");
const root = async (m: Machine, runtimeId: string, projectId: string) =>
  (await m.request({ type: "CreateSession", runtimeId, projectId, config: { permissionMode: "full-access" } })).id;
const calls = async (m: Machine, id: string) => (await m.stats()).calls.filter(s => s === id).length;

async function legacy(dir: string) {
  const home = join(dir, "old");
  const old = await import(resolve(process.env.E1_OLD ?? "../old/daemon", "dist/api/server.js"));
  const daemon = await old.startDaemon({ home, drivers: [new FakeRuntime()] });
  try {
    const c = await Client.connect(paths(home).socket);
    try {
      const { runtimes } = await c.request({ type: "ListRuntimes" });
      const { id: sessionId } = await c.request({ type: "CreateSession", runtimeId: runtimes[0]!.id });
      await c.request({ type: "SendTurn", sessionId, text: "local-v4" });
      await until(() => c.request({ type: "GetSnapshot", sessionId }), s => turns(s).at(-1)?.status === "completed");
      await assert.rejects(c.request({ type: "ListDelegationTargets", sessionId }),
        { detail: { type: "CommandError", code: "PeerUnsupported", message: "Upgrade the daemon to support remote delegation" } });
    } finally { c.close(); }
  } finally { await daemon.close(); }
}

let scenario = real ? "E16" : "E01";
function pass(evidence: string) {
  console.log(scenario, "PASS", evidence);
  scenario = "E" + String(Number(scenario.slice(1)) + 1).padStart(2, "0");
}

await pair(async (a, b) => {
  const { peerId: source } = await a.request({ type: "GetPeerIdentity" });
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const offer = parsePairingLink(link);
  const address = direct ? direct + ":" + b.port : "127.0.0.1:" + a.port;
  if (direct) assert(offer.addresses.includes(address), "B 的配对邀请缺少 " + address);
  const input = encodePairingLink({ ...offer, addresses: [address] });
  const { peerId, outboundEnabled } = await a.control<PeerTarget>({ op: "cli", args: ["peer", "pair", "--stdin"], input });
  if (direct) console.log("A → B TCP 配对成功", address);
  const runtimeId = (await a.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  const runtime = async () => (await b.request({ type: "ListRuntimes" })).runtimes;
  const targetRuntimeId = (await runtime())[0]!.id;
  const parent = await root(a, runtimeId, "A");
  const grant = (access: PeerAccess, project?: PeerAccess) => b.request({
    type: "SetPeerGrant", peerId: source, enabled: true, access,
    projectOverrides: project ? [{ projectId: "B", access: project }] : [],
  });
  const enable = (enabled = true) => a.request({ type: "SetPeerEnabled", peerId, enabled });
  const peer = async () => (await a.request({ type: "ListPeers" })).peers.find(p => p.peerId === peerId)!;
  const online = () => until(peer, p => p.state === "online");
  const command = (id: string, fields: Partial<Delegate> = {}): Delegate => ({
    type: "Delegate", sessionId: parent, delegationId: id, task: id, canDelegate: false,
    targetPeerId: peerId, targetRuntimeId, base: { type: "Commit", value: b.head }, ...fields,
  });
  const send = (id: string, fields?: Partial<Delegate>) => a.request(command(id, fields));
  const card = async (id: string, owner = parent) => (await a.snapshot(owner)).items.find(
    (i): i is DelegationItem => i.type === "delegation" && i.delegation.id === id)!;
  const receipt = async (id: string, revision = 1) => {
    const item = await until(() => card(id), i => {
      if (real && i.pending?.length) throw Error(id + " 等待人工处理 " + i.pending[0]!.kind);
      if (real && i.delegation.state === "failed") throw Error(id + " " + i.reason);
      return i.receipt?.revision === revision && !!i.receipt.deliveredToTurnId;
    }, real ? 150000 : 15000);
    assert.equal(item.receipt!.status, "completed", item.receipt!.reason);
    await finished(a, parent);
    return item.receipt!;
  };
  const disabled = { code: "RemoteDelegationDisabled" };
  const denied = { code: "PermissionDenied" };
  assert.equal(outboundEnabled, true);
  const initial = await b.request({ type: "GetPeerGrant", peerId: source });
  assert.equal(initial.enabled, true);
  assert.equal(initial.access, "full");
  if (!real) {
    await enable(false);
    await assert.rejects(send("off"), disabled);
    await b.request({ type: "SetPeerGrant", peerId: source, enabled: false });
    await enable();
    await until(peer, p => p.error === disabled.code);
    await assert.rejects(send("no-grant"), disabled);
  }
  await grant(real ? "collaborate" : "full");
  await enable();
  await online();
  // 先看待办怎样送到用户面前，上级判断审批另有一段。
  const review = (host: typeof a | typeof b, requireApproval: boolean) =>
    host.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval });
  await review(a, true);
  await review(b, true);
  if (real) {
    const runtimes = await until(runtime, rs => rs.every(r => r.discoveryStatus !== "discovering"), 60000);
    for (const r of runtimes) console.log(r.harness, r.cliVersion, r.discoveryStatus, r.capabilities.permissionModes);
    const pi = runtimes.find(r => r.harness === "pi")!;
    await assert.rejects(send("pi", { targetRuntimeId: pi.id }), { ...denied, message: /full-access/ });
    assert.equal((await b.stats()).sessions, 0);
    console.log("Pi PermissionDenied 需完全档");
    const only = process.argv[3];
    assert(!only || only === "claude" || only === "codex");
    for (const name of only ? [only] : ["claude", "codex"]) {
      const r = runtimes.find(r => r.harness === name)!;
      assert.equal(r.discoveryStatus, "ready", r.discoveryError);
      const permissionMode = name === "codex" ? "auto" : "approval-required";
      const child = await send(name, { targetRuntimeId: r.id, config: { permissionMode },
        task: "只读取当前工作目录里的 answer.txt。仅返回文件中那一行，不要加格式、不要修改文件或执行其他任务。" });
      const result = await receipt(name);
      const snapshot = await b.snapshot(child.childSessionId!);
      console.log(name, child.effectiveAccess, result.permissionMode, result.status, snapshot.usage);
      assert.equal(child.effectiveAccess, "collaborate");
      assert.equal(result.permissionMode, permissionMode);
      assert.equal(child.base?.resolvedCommit, b.head);
      const cwd = join(b.home, "data/workspaces", session(snapshot).workspaceId!);
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }), "");
      assert.equal(result.text.trim(), b.answer);
    }
    if (only) scenario += " " + only;
    return pass("answer.txt @" + b.head + "；工作区干净，Pi 协作档拒绝");
  }

  const first = await a.control<Delegation>({ op: "cli", args: ["delegate", "--from", parent, "--peer", peerId,
    "--id", "cli", "--runtime", targetRuntimeId, "--commit", b.head, "--task", "hello"] });
  const child = session(await b.snapshot(first.childSessionId!));
  assert.equal(child.kind, "main");
  assert.equal(child.readOnly, false);
  assert.equal(child.delegatedFrom?.peerId, source);
  assert.equal((await receipt("cli")).text, "hello");
  pass("peer pair --stdin + delegate → main " + child.id + " #1 hello");

  const reverse = await root(b, targetRuntimeId, "B");
  await assert.rejects(b.request(command("reverse", { sessionId: reverse, targetPeerId: source,
    targetRuntimeId: runtimeId })), disabled);
  await grant("full", "read-only");
  await assert.rejects(send("read-only"), denied);
  await b.request({ type: "SetPeerGrant", peerId: source, enabled: false });
  await until(peer, p => p.error === disabled.code);
  await assert.rejects(send("revoked"), disabled);
  await grant("full");
  await enable();
  await online();
  pass("默认单向完全档，关闭、反向、撤销 RemoteDelegationDisabled；项目只读 PermissionDenied");

  const read = await send("read");
  assert.equal(read.base?.resolvedCommit, b.head);
  assert.equal((await receipt("read")).text, b.answer);
  assert.notEqual(a.answer, b.answer);
  assert.equal((await a.stats()).original, "A-dirty");
  assert.equal((await b.stats()).original, "B-dirty");
  pass("read @" + b.head + "；A/B 原文件不变");

  const beforeA = await a.stats();
  const beforeB = await b.stats();
  const unchanged = async () => {
    assert.deepEqual(await a.stats(), beforeA);
    assert.deepEqual(await b.stats(), beforeB);
  };
  await assert.rejects(send("missing", { base: undefined }), { code: "RemoteCommitMissing" });
  await unchanged();
  pass("A HEAD " + a.head + " RemoteCommitMissing；两端执行增量 0");

  await assert.rejects(send("no-project", { projectId: "missing" }), { code: "RemoteProjectMissing" });
  await b.stop();
  await until(peer, p => p.state === "offline");
  await assert.rejects(send("offline"), { code: "TargetOffline" });
  await b.start();
  await online();
  await unchanged();
  assert(!(await card("offline")) && !(await card("no-project")));
  pass("RemoteProjectMissing、TargetOffline；恢复后无排队或本机回退");

  const results = await a.control<Delegation[]>({ op: "race", command: command("race") });
  assert.equal(results.length, 10);
  assert(results.every(d => d.childSessionId && d.childSessionId === results[0]!.childSessionId));
  await receipt("race");
  const after = await b.stats();
  assert.deepEqual([after.sessions - beforeB.sessions, after.calls.length - beforeB.calls.length,
    after.worktrees - beforeB.worktrees], [1, 1, 1]);
  pass("10 并发 → 1 session / 1 turn / 1 worktree");

  await b.control({ op: "drop", id: "lost-response" });
  assert.equal((await send("lost-response")).state, "unknown");
  const accepted = (await b.stats()).accepted!;
  await online();
  await receipt("lost-response");
  assert.equal((await card("lost-response")).delegation.childSessionId, accepted);
  assert.equal(await calls(b, accepted), 1);
  pass("unknown → " + accepted + "；首轮 1 次");

  const notifications = async (id: string) => turns(await a.snapshot(parent))
    .filter(t => t.text.includes('<tenon-event kind="receipt"'))
    .map(t => JSON.parse(t.text.split("\n")[2]!)).filter(r => r.delegationId === id).map(r => r.revision);
  const two = (await send("two", { task: "wait" })).childSessionId!;
  const waiting = (await last(b, two))!;
  await enable(false);
  await b.request({ type: "SteerTurn", sessionId: two, turnId: waiting.id, text: "one" });
  await finished(b, two);
  await b.request({ type: "SendTurn", sessionId: two, text: "two" });
  await finished(b, two);
  assert.deepEqual(await notifications("two"), []);
  await enable();
  await online();
  await receipt("two", 2);
  assert.deepEqual(await notifications("two"), [1, 2]);
  pass("断开期间完成两轮；恢复后通知 [1,2]");

  await b.control({ op: "drop", id: "ack" });
  await send("ack");
  const delivery = () => a.control<{ acked: boolean; deliveredToTurnId?: string }>({
    op: "delivery", parentSessionId: parent, delegationId: "ack",
  });
  await receipt("ack");
  assert((await b.stats()).lost > 0);
  const pending = await delivery();
  assert.equal(pending.acked, false);
  assert(pending.deliveredToTurnId);
  await b.control({ op: "drop", id: "" });
  const acked = await until(delivery, d => d.acked);
  assert.equal(acked.deliveredToTurnId, pending.deliveredToTurnId);
  assert.deepEqual(await notifications("ack"), [1]);
  pass("ACK false → true；同一唤醒轮 " + acked.deliveredToTurnId);

  const busy = await root(a, runtimeId, "A");
  await a.request({ type: "SendTurn", sessionId: busy, text: "wait" });
  const interrupted = (await send("restart", { task: "wait", sessionId: busy, notification: "none" })).childSessionId!;
  assert.equal((await last(a, busy))?.status, "running");
  assert.equal((await last(b, interrupted))?.status, "running");
  await a.stop(true);
  await a.start();
  await online();
  assert.equal((await last(a, busy))?.status, "failed");
  await until(() => card("restart", busy), i => i.delegation.state === "running");
  await b.stop(true);
  await b.start();
  await online();
  await until(() => card("restart", busy), i => i.delegation.revision === 1);
  assert.equal((await last(b, interrupted))?.status, "failed");
  assert.equal(await calls(a, busy), 1);
  assert.equal(await calls(b, interrupted), 1);
  assert.equal(await calls(b, child.id), 1);
  assert.deepEqual(await notifications("ack"), [1]);
  pass("A/B SIGKILL；未完成轮均 failed 各调用 1 次，已完成未重复");

  const treeRoot = await root(a, runtimeId, "A");
  const tree = () => a.request({ type: "GetDelegationTree", sessionId: treeRoot });
  const local = (m: Machine, sessionId: string, id: string, task = id) => m.request(command(id, {
    sessionId, targetRuntimeId: m === a ? runtimeId : targetRuntimeId, targetPeerId: undefined,
    base: undefined, task, notification: "none", canDelegate: true,
  }));
  const one = (await local(a, treeRoot, "one")).childSessionId!;
  await finished(a, one);
  const branch = (await send("branch", { sessionId: one, canDelegate: true, notification: "none" })).childSessionId!;
  await finished(b, branch);
  await assert.rejects(b.request(command("to-C", { sessionId: branch, targetDeviceId: "third",
    targetPeerId: undefined })), denied);
  const three = (await local(b, branch, "three")).childSessionId!;
  await finished(b, three);
  const four = (await local(b, three, "four")).childSessionId!;
  await finished(b, four);
  const five = (await local(b, four, "five", "wait")).childSessionId!;
  await assert.rejects(local(b, five, "six"), { code: "DelegationDepthExceeded" });
  const edges = await tree();
  assert(!edges.incompleteDevices?.length);
  assert.deepEqual(edges.delegations.map(d => d.depth), [1, 2, 3, 4, 5]);
  assert.deepEqual(edges.delegations.map(d => d.childSessionId), [one, branch, three, four, five]);
  pass("根树 [1,2,3,4,5]；六层 DelegationDepthExceeded，转派第三机 PermissionDenied");

  const leaf = (await local(b, branch, "leaf", "wait")).childSessionId!;
  const sibling = (await local(a, treeRoot, "sibling", "wait")).childSessionId!;
  await a.request({ type: "CancelDelegation", sessionId: treeRoot, delegationId: "one" });
  for (const id of [five, leaf]) await until(() => last(b, id), t => t?.status === "cancelled");
  assert.equal((await last(a, sibling))?.status, "running");
  await a.request({ type: "CancelSession", sessionId: sibling });
  pass("跨过空闲中间节点，2 个后代 cancelled，兄弟 running");

  const dialogs = (await send("dialogs")).childSessionId!;
  const seen = new Set<string>();
  for (const kind of ["approval", "question", "form", "url"]) {
    const item = await until(() => card("dialogs"), i => !!i.pending?.some(p => !seen.has(p.itemId)));
    assert.equal(item.pending!.length, 1);
    const ref = item.pending![0]!;
    seen.add(ref.itemId);
    const native = (await b.snapshot(dialogs)).items.find(i => i.id === ref.itemId)!;
    assert.equal(native.status, "pending");
    assert.deepEqual(ref, { deviceId: item.delegation.deviceId, sessionId: dialogs, itemId: native.id,
      turnId: native.turnId, kind: kind === "approval" ? kind : "question", status: "pending",
      delegationId: "dialogs", rootSessionId: parent,
      ...(kind === "approval" && { agentReviewable: true, approval: { prompt: "Allow once?", options: ["allowOnce", "deny"],
        tool: { title: "E1", kind: "other", inputSummary: "E1" } } }) });
    if (kind === "approval") {
      assert.equal(native.type, "approval");
      await b.request({ type: "DecideApproval", sessionId: dialogs, approvalId: native.id, decision: "allowOnce" });
    } else {
      assert(native.type === "question");
      assert.equal(native.elicitation?.type ?? "question", kind);
      if (kind === "form") assert(native.secret);
      await b.request({ type: "AnswerQuestion", sessionId: dialogs, questionId: native.id,
        answer: kind === "form" ? { selected: ["accept"], text: "", mcpContent: { pin: "E1-PIN-" + randomUUID() } }
          : kind === "url" ? { selected: ["decline"], text: "" } : { selected: [], text: "private-reply" } });
    }
  }
  assert.equal((await receipt("dialogs")).text, "pin [redacted]");
  assert.equal((await card("dialogs")).pending?.length, 0);
  const anchor = (await send("nested", { task: "wait", canDelegate: true, notification: "none" })).childSessionId!;
  const grand = (await local(b, anchor, "grand", "approve")).childSessionId!;
  const nested = () => card("nested");
  const approval = (await until(nested, i => i.pending?.[0]?.kind === "approval")).pending![0]!;
  assert.equal(approval.sessionId, grand);
  assert.equal(approval.delegationId, "nested");
  await b.request({ type: "SteerTurn", sessionId: anchor, turnId: (await last(b, anchor))!.id, text: "done" });
  assert.deepEqual((await until(nested, i => i.delegation.state === "completed")).pending, [approval]);
  await b.request({ type: "DecideApproval", sessionId: grand, approvalId: approval.itemId, decision: "allowOnce" });
  await finished(b, grand);
  await until(nested, i => i.pending?.length === 0);
  await b.request({ type: "SendTurn", sessionId: grand, text: "ask" });
  const question = (await until(nested, i => i.pending?.[0]?.kind === "question")).pending![0]!;
  assert.equal(question.sessionId, grand);
  assert.equal(question.delegationId, "nested");
  await b.request({ type: "AnswerQuestion", sessionId: grand, questionId: question.itemId,
    answer: { selected: ["1"], text: "" } });
  await finished(b, grand);
  assert.equal((await until(nested, i => i.pending?.length === 0)).delegation.revision, 1);
  await review(a, false);
  for (const tool of ["approve", "escalate"] as const) {
    const id = "review-" + tool;
    const child = (await send(id, { task: "approve", notification: "none" })).childSessionId!;
    const item = await until(() => card(id), i => !!i.pending?.[0]?.agentReviewable);
    const ref = item.pending![0]!;
    assert.equal(ref.approval?.prompt, "Read file?");
    const wake = await until(() => last(a, parent), t => !!t?.text.includes(id) && t.status === "completed");
    assert(wake && wake.text.includes('<tenon-event kind="approval"'));
    const { approvalId } = JSON.parse(wake.text.split("\n").at(-2)!);
    assert.notEqual(approvalId, ref.itemId);
    assert.deepEqual(await a.control({ op: "decide", sessionId: parent, approvalId, tool }), { type: "Ok" });
    const native = (await b.snapshot(child)).items.find(i => i.id === ref.itemId);
    assert(native?.type === "approval");
    if (tool === "approve") {
      assert.equal(native.decision, "allowOnce");
      assert.equal(native.decidedBy, "agent");
      assert.deepEqual(native.decidedByAgent, { sessionId: parent, reason: "Test read" });
    } else {
      assert.equal(native.status, "pending");
      await until(() => card(id), i => !!i.pending?.length && !i.pending[0]!.agentReviewable && !i.pending[0]!.approval);
      await b.request({ type: "DecideApproval", sessionId: child, approvalId: ref.itemId, decision: "deny" });
    }
    await finished(b, child);
    await until(() => card(id), i => i.pending?.length === 0);
  }
  await review(a, true);
  assert.equal(await a.control({ op: "privacy" }), true);
  pass("直接上级 approve 和 escalate，受托轮结束保留孙会话审批，续聊提问独立清除，密文 [redacted]，A 帧及 SQLite/WAL 无原文");

  const cursor = (await b.snapshot(dialogs)).cursor;
  await b.stop(true);
  await until(peer, p => p.state === "offline");
  const localId = await root(a, runtimeId, "A");
  await a.request({ type: "SendTurn", sessionId: localId, text: "offline-local" });
  await finished(a, localId);
  const localCursor = (await a.snapshot(localId)).cursor;
  await b.start();
  await online();
  await b.request({ type: "SendTurn", sessionId: dialogs, text: "resumed" });
  await finished(b, dialogs);
  const current = (await b.snapshot(dialogs)).cursor;
  const c = await Client.connect(paths(b.home).socket);
  try {
    const { streamId, highWater } = await c.request({ type: "Subscribe", sessionId: dialogs, cursor });
    assert.equal(highWater, current);
    assert(current > cursor);
    const seq: number[] = [];
    c.on("stream", frame => {
      if (frame.streamId === streamId && frame.type === "StreamData") seq.push(frame.event.seq);
    });
    c.credit(streamId, current - cursor + 1);
    await until(async () => seq, s => s.length >= current - cursor);
    assert.deepEqual(seq, Array.from({ length: current - cursor }, (_, i) => cursor + i + 1));
  } finally { c.close(); }
  assert.equal((await receipt("dialogs", 2)).text, "resumed");
  assert.equal((await a.snapshot(localId)).cursor, localCursor);
  pass("B 离线期间 A 本机轮完成 cursor=" + localCursor + "；B 连续回放 " + (cursor + 1) + ".." + current);

  await legacy(b.home);
  pass("旧 v4 SendTurn completed，ListDelegationTargets → PeerUnsupported 提示升级");
}).catch(error => {
  console.error(scenario, "FAIL", error);
  process.exitCode = 1;
});
