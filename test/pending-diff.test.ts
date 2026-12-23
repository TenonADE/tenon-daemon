import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { pendingDiff } from "../src/runtime/claude/pending-diff.js";
import { requestTool } from "../src/runtime/claude/permissions.js";
import { HostedTurn } from "../src/core/hosted-turn.js";
import type { RuntimeEvent, RuntimeSession, TurnCallbacks } from "../src/runtime/driver.js";
import { fileDiff } from "../src/runtime/diff.js";
import { tool } from "../src/runtime/items.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore } from "./helpers.js";

function workspace() {
  const root = tempHome();
  const cwd = join(root, "work");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "a.txt"), "one\ntwo\nthree\ntwo\n");
  writeFileSync(join(root, "outside.txt"), "private\n");
  return { root, cwd, file: join(cwd, "a.txt") };
}

it("写新文件标空的 oldText，覆盖旧文件只列变化的行", async () => {
  const { cwd, file } = workspace();
  const created = join(cwd, "sub/new.txt");
  expect(await pendingDiff("Write", { file_path: created, content: "x\ny\n" }, cwd)).toEqual({
    type: "diff", path: created, oldText: "", additions: 2, deletions: 0, truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, oldText: "", newText: "x\ny\n" }],
  });
  expect(await pendingDiff("Write", { file_path: file, content: "one\n2\nthree\ntwo\n" }, cwd)).toEqual({
    type: "diff", path: file, additions: 1, deletions: 1, truncated: false,
    hunks: [{ oldStart: 2, newStart: 2, oldText: "two\n", newText: "2\n" }],
  });
});

it("Edit 和 MultiEdit 按现有文件定位行号，替换文本中的 $ 原样保留", async () => {
  const { cwd, file } = workspace();
  const edit = { file_path: file, old_string: "two", new_string: "$&" };
  expect(await pendingDiff("Edit", edit, cwd)).toBeUndefined();
  expect(await pendingDiff("MultiEdit", { file_path: file, edits: [edit] }, cwd)).toBeUndefined();
  expect((await pendingDiff("Edit", { ...edit, old_string: "three" }, cwd))?.hunks).toEqual([{ oldStart: 3, newStart: 3, oldText: "three\n", newText: "$&\n" }]);
  expect((await pendingDiff("Edit", { ...edit, replace_all: true }, cwd))?.hunks.map(h => h.oldStart)).toEqual([2, 4]);
  const edits = [{ old_string: "one", new_string: "1" }, { old_string: "1\ntwo", new_string: "1\n2" }];
  expect(await pendingDiff("MultiEdit", { file_path: file, edits }, cwd)).toMatchObject({ additions: 2, deletions: 2 });
});

it("目录外、符号链接指向目录外、管道、二进制和对不上的内容都不给 diff", async () => {
  const { root, cwd, file } = workspace();
  symlinkSync(join(root, "outside.txt"), join(cwd, "link.txt"));
  symlinkSync(root, join(cwd, "out"));
  symlinkSync(join(root, "missing"), join(cwd, "dangling"));
  for (const file_path of ["out/new.txt", "out/sub/new.txt", "dangling/new.txt"]) {
    expect(await pendingDiff("Write", { file_path, content: "x" }, cwd)).toBeUndefined();
  }
  execFileSync("mkfifo", [join(cwd, "pipe")]);
  writeFileSync(join(cwd, "bin"), "a\0b");
  for (const path of [join(root, "outside.txt"), join(root, "missing.txt"), "../outside.txt", join(cwd, "link.txt"), join(cwd, "pipe"), join(cwd, "bin"), cwd]) {
    expect(await pendingDiff("Write", { file_path: path, content: "x" }, cwd)).toBeUndefined();
  }
  expect(await pendingDiff("Edit", { file_path: file, old_string: "absent", new_string: "x" }, cwd)).toBeUndefined();
  expect(await pendingDiff("Read", { file_path: file }, cwd)).toBeUndefined();
  expect(await pendingDiff("Write", { file_path: file, content: "x" }, join(root, "gone"))).toBeUndefined();
});

it("有 diff 时题面不再附带原始输入，没有时保持原样", async () => {
  const { root, cwd, file } = workspace();
  const { signal } = new AbortController();
  const requestPermission = vi.fn().mockResolvedValue("deny");
  const ask = async (path: string) => {
    await requestTool({ signal, requestPermission, askQuestion: vi.fn() }, signal,
      ["Write", { file_path: path, content: "x" }, { signal, requestId: "r", toolUseID: "t" }], cwd);
    return requestPermission.mock.calls.at(-1)![0];
  };
  expect(await ask(file)).toMatchObject({ prompt: "Write " + file, diffs: [{ path: file }] });
  const outside = await ask(join(root, "outside.txt"));
  expect(outside.prompt).toContain('"content":"x"');
  expect(outside.diffs).toBeUndefined();
});

it("工具自带的 diff 随审批给出，超过单帧上限时只留路径和行数", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  const contents = ["small\n", "line\n".repeat(120_000)];
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      for (const [index, text] of contents.entries()) {
        const call = { ...tool("edit" + index, "edit", "apply_patch", null, "pending"), content: [fileDiff("a.txt", "", text)] };
        await callbacks.requestPermission({ tool: call, prompt: "apply_patch", options: ["allowOnce", "deny"] });
      }
      yield { type: "TurnEnded", status: "completed" };
    },
  }));
  const { call, create, store } = testCore(driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "go" });
  const pending = () => vi.waitFor(() => {
    const item = store.snapshot(sessionId).items.find(i => i.type === "approval" && i.status === "pending");
    if (item?.type !== "approval") throw new Error("Not pending");
    return item;
  });
  const small = await pending();
  expect(small.diffs).toEqual([fileDiff("a.txt", "", "small\n")]);
  await call({ type: "DecideApproval", sessionId, approvalId: small.id, decision: "allowOnce" });
  const large = await pending();
  const compact = [{ type: "diff", path: "a.txt", hunks: [], additions: 120_000, deletions: 0, truncated: true }];
  expect(large.diffs).toEqual(compact);
  await call({ type: "DecideApproval", sessionId, approvalId: large.id, decision: "deny" });
  expect(store.item(sessionId, large.id)).toMatchObject({ status: "answered", decision: "deny", diffs: compact });
});

it("远端 Run 的审批回调放不下改动正文时同样只留路径和行数", async () => {
  const push = vi.fn();
  const turn = { type: "Turn", id: "t", runId: "r", text: "go", config: {}, status: "running" } as const;
  const hosted = new HostedTurn(turn, push, new AbortController().signal, new Set());
  const native = { async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    await callbacks.requestPermission({ tool: tool("w", "edit", "Write", null), prompt: "Write a.txt", options: ["allowOnce", "deny"],
      diffs: [fileDiff("a.txt", "", "line\n".repeat(120_000))] });
    yield { type: "TurnEnded", status: "completed" };
  } } as unknown as RuntimeSession;
  const done = hosted.drive(native, () => {});
  const { data } = push.mock.calls[0]![0];
  expect(data.request.diffs).toMatchObject([{ path: "a.txt", hunks: [], additions: 120_000, truncated: true }]);
  hosted.resolve({ type: "ResolveRemoteCallback", runId: "r", callbackId: data.request.id, result: { type: "approval", decision: "deny" } });
  expect(await done).toMatchObject({ status: "completed" });
});
