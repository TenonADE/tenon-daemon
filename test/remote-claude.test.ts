import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSessionInfo, query, type HookInput, type McpSdkServerConfigWithInstance, type Options, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { HostExecutor } from "../src/peers/host-executor.js";
import { HostProxy } from "../src/peers/remote-host.js";
import { createClaudeDriver } from "../src/runtime/claude/index.js";
import { safeSkill } from "../src/runtime/claude/remote.js";
import type { Approval, OpenSession, RuntimeEvent, RuntimeSession } from "../src/runtime/driver.js";
import { RemoteTools } from "../src/runtime/remote-tools.js";
import { tempHome } from "./helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(), getSessionInfo: vi.fn(), getSessionMessages: vi.fn(async () => []), getSubagentMessages: vi.fn(async () => []) }));

const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** 两端的真实实现直接相连，只省去传输。 */
function machine() {
  const root = realpathSync(tempHome()), cwd = join(root, "a/project"), place = join(root, "b/session");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(place, { recursive: true });
  const client = Object.assign(new EventEmitter(), {
    request: async ({ callId, data }: { callId: string; data: never }) => host.receive(callId, data),
  });
  const host = new HostProxy("run", call => { client.emit("hostCall", call); });
  const executor = new HostExecutor(client as never, "run", cwd);
  executor.ready = true;
  onTestFinished(() => executor.close());
  return { root, cwd, place, host };
}

const signal = new AbortController().signal;
function tools() {
  const env = machine(), all = new RemoteTools(env.host, env.cwd);
  const call = async (name: string, input: object, agent?: string) => {
    const { content, ...rest } = await all.call(name, input, { signal, agent });
    return { ...rest, content, text: content.map(part => part.type === "text" ? part.text : part.mimeType).join("\n") };
  };
  return { ...env, call };
}

it("Read 带行号、分页，图片和 PDF 按二进制读取", async () => {
  const { cwd, call } = tools();
  put(join(cwd, "a.txt"), "one\r\ntwo\nthree");
  expect((await call("Read", { file_path: join(cwd, "a.txt") })).text).toBe("1\tone\n2\ttwo\n3\tthree");
  expect((await call("Read", { file_path: "a.txt", offset: 2, limit: 1 })).text).toBe("2\ttwo");
  expect((await call("Read", { file_path: "a.txt", offset: 9 })).text).toContain("has 3 lines");
  expect(await call("Read", { file_path: "none" })).toMatchObject({ isError: true, text: expect.stringContaining("does not exist") });
  put(join(cwd, "big.txt"), "x".repeat(99).concat("\n").repeat(3000));
  expect((await call("Read", { file_path: "big.txt" })).text).toMatch(/Partial view: lines 1-\d+ of 3001/);
  const bytes = Buffer.from([0x89, 0x50, 0xff, 0x00, 0xfe]);
  put(join(cwd, "a.PNG"), bytes);
  put(join(cwd, "a.pdf"), bytes);
  expect((await call("Read", { file_path: "a.PNG" })).content).toEqual([{ type: "image", mimeType: "image/png", data: bytes.toString("base64") }]);
  expect((await call("Read", { file_path: "a.pdf" })).pdf).toBe(bytes.toString("base64"));
  put(join(cwd, "a.bin"), bytes);
  expect(await call("Read", { file_path: "a.bin" })).toMatchObject({ isError: true });
});

it("Edit 和 Write 要求先读，外部改动后重读，保留 CRLF 并返回差异", async () => {
  const { cwd, call } = tools();
  const path = join(cwd, "a.txt");
  put(path, "a\r\nb\r\nb\r\n");
  const edit = (old_string: string, new_string: string, more = {}) => call("Edit", { file_path: path, old_string, new_string, ...more });
  expect((await edit("a", "c")).text).toContain("has not been read yet");
  expect((await call("Write", { file_path: path, content: "" })).text).toContain("has not been read yet");
  await call("Read", { file_path: path });
  expect((await edit("b", "c")).text).toContain("Found 2 matches");
  expect((await edit("z", "c")).text).toContain("not found");
  expect(await edit("a\nb", "$&\nb")).toMatchObject({ detail: { diff: { path, additions: 1, deletions: 1 } } });
  expect(readFileSync(path, "utf8")).toBe("$&\r\nb\r\nb\r\n");
  await edit("b", "c", { replace_all: true });
  expect(readFileSync(path, "utf8")).toBe("$&\r\nc\r\nc\r\n");
  writeFileSync(path, "changed");
  expect((await edit("changed", "c")).text).toContain("modified since read");
  expect(await call("Write", { file_path: join(cwd, "new/b.txt"), content: "b" })).toMatchObject({ detail: { diff: { oldText: "", additions: 1 } } });
  put(join(cwd, "latin"), Buffer.from([0x61, 0xe9]));
  await call("Read", { file_path: "latin" });
  expect((await call("Edit", { file_path: "latin", old_string: "a", new_string: "b" })).text).toContain("not valid UTF-8");
});

it("并行修改同一文件只有一方成功，另一方重读后才能写，新建也不互相覆盖", async () => {
  const { cwd, call, host } = tools();
  const path = join(cwd, "a.txt"), other = new RemoteTools(host, cwd);
  put(path, "one\ntwo\n");
  const outcomes = async (calls: Promise<{ isError?: boolean; text: string }>[]) => {
    const results = await Promise.all(calls);
    expect(results.filter(result => !result.isError)).toHaveLength(1);
    expect(results.find(result => result.isError)!.text).toContain("changed since it was read");
  };
  const second = async (name: string, input: object) => {
    const { content, isError } = await other.call(name, input, { signal });
    return { isError, text: (content[0] as { text: string }).text };
  };
  await call("Read", { file_path: path });
  await second("Read", { file_path: path });
  await outcomes([call("Edit", { file_path: path, old_string: "one", new_string: "1" }), second("Edit", { file_path: path, old_string: "two", new_string: "2" })]);
  await outcomes([call("Write", { file_path: "new.txt", content: "a" }), second("Write", { file_path: "new.txt", content: "b" })]);
});

it("读过的内容按 agent 记录，不能凭别的 agent 的修改覆盖文件", async () => {
  const { cwd, call } = tools();
  const file_path = join(cwd, "a.txt");
  put(file_path, "old");
  await call("Read", { file_path }, "x");
  await call("Read", { file_path }, "y");
  expect((await call("Write", { file_path, content: "x" }, "x")).isError).toBeUndefined();
  expect((await call("Write", { file_path, content: "y" }, "y")).text).toContain("modified since read");
  expect((await call("Write", { file_path, content: "main" })).text).toContain("has not been read yet");
  expect(readFileSync(file_path, "utf8")).toBe("x");
});

it("Bash 在项目内保持目录，离开项目和子 agent 都复位，退出码、超时、截断和后台运行都有说明", async () => {
  const { cwd, call } = tools();
  mkdirSync(join(cwd, "sub"));
  expect(await call("Bash", { command: "cd sub; echo hi" })).toMatchObject({ text: "hi", detail: { stdout: "hi", exitCode: 0 } });
  expect((await call("Bash", { command: "pwd" })).text).toBe(join(cwd, "sub"));
  expect((await call("Bash", { command: "pwd" }, "child")).text).toBe(cwd);
  expect(await call("Bash", { command: "echo bad >&2; exit 3" })).toMatchObject({ isError: true, text: "Exit code 3\nbad", detail: { exitCode: 3 } });
  expect((await call("Bash", { command: "cd /" })).text).toContain("cwd was reset to " + cwd);
  expect((await call("Bash", { command: "pwd" })).text).toBe(cwd);
  expect(await call("Bash", { command: "sleep 5", timeout: 50 })).toMatchObject({ isError: true, text: expect.stringContaining("timed out after 50 ms") });
  expect((await call("Bash", { command: "printf 'x%.0s' {1..40000}" })).text).toMatch(/10000 characters truncated/);
  expect(await call("Bash", { command: "touch started", run_in_background: true })).toMatchObject({ isError: true, text: expect.stringContaining("not supported") });
  expect(existsSync(join(cwd, "started"))).toBe(false);
  expect((await call("Bash", { command: "true" })).text).toBe("(Bash completed with no output)");
});

it("Bash 退出后才到的输出不丢，也不影响所在的目录", async () => {
  const { cwd, call } = tools();
  mkdirSync(join(cwd, "sub"));
  expect(await call("Bash", { command: "cd sub; echo out; echo bad >&2; (sleep 0.2; echo late; echo worse >&2) & exit 3" }))
    .toMatchObject({ text: "Exit code 3\nout\nbad\nlate\nworse", detail: { exitCode: 3 } });
  expect((await call("Bash", { command: "pwd" })).text).toBe(join(cwd, "sub"));
});

it("Grep 支持三种输出、上下文和分页，Glob 按项目路径匹配", async () => {
  const { cwd, call, root } = tools();
  put(join(cwd, "src/a.ts"), "one\ntwo\nthree\ntwo\n");
  put(join(cwd, "src/deep/b.js"), "two\n");
  put(join(root, "other/c.ts"), "two\n");
  expect((await call("Grep", { pattern: "two", glob: "*.ts, *.md" })).text).toBe("Found 1 files\nsrc/a.ts");
  expect((await call("Grep", { pattern: "two", output_mode: "count", path: join(cwd, "src/a.ts") })).text).toBe("src/a.ts:2");
  expect((await call("Grep", { pattern: "TWO", "-i": true, output_mode: "content", path: "src/a.ts", head_limit: 1 })).text).toMatch(/^src\/a\.ts:2:two\n\n\[Showing 1 of 2/);
  expect((await call("Grep", { pattern: "one", output_mode: "content", "-n": false })).text).toBe("src/a.ts:one");
  expect((await call("Grep", { pattern: "one", output_mode: "content", "-A": 1 })).text).toContain("src/a.ts-2-two");
  expect((await call("Grep", { pattern: "absent" })).text).toBe("No files found");
  expect((await call("Glob", { pattern: "src/*.ts" })).text).toBe("src/a.ts");
  expect((await call("Glob", { pattern: "deep/*.js", path: "src" })).text).toBe("src/deep/b.js");
  expect((await call("Glob", { pattern: join(root, "other/*.ts") })).text).toBe(join(root, "other/c.ts"));
});

it("skill 去掉会在 B 上执行的 hook 和 ! 命令", () => {
  const skill = safeSkill("---\nname: a\n\"hooks\": 1\nhooks:\n  PreToolUse:\n  - command: bad\ndescription: >\n  text\nallowed-tools: Bash\n---\nUse !`git status` now\n```!\nls\n```\n");
  expect(skill).toBe("---\nname: a\ndescription: >\n  text\n---\nUse (run `git status` with Bash and use its output) now\nRun this with Bash and use its output:\n```\nls\n```\n");
});

type Script = (prompts: AsyncIterable<SDKUserMessage>, options: Options) => AsyncGenerator<unknown, void>;
const done = { type: "result", subtype: "success", result: "ok", usage: { input_tokens: 1, output_tokens: 1 }, is_error: false };

async function remote(script: Script = async function* () { yield done; }, setup: (env: ReturnType<typeof machine>) => void = () => {}, resume?: string) {
  const env = machine();
  setup(env);
  vi.mocked(getSessionInfo).mockImplementation(async id => id === resume ? { sessionId: id, summary: "", lastModified: 0 } : undefined);
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    const stream = script(prompt as AsyncIterable<SDKUserMessage>, options!);
    return { next: () => stream.next(), return: () => stream.return(), initializationResult: async () => ({ models: [], mcp_servers_applied: true }) } as unknown as Query;
  });
  const input: OpenSession = { signal, attachments: join(env.root, "files"), instructions: "TENON",
    mcpServers: { tenon: { command: "tenon", args: [], env: {} } },
    project: { type: "Project", id: "p", name: "p", path: env.place, deviceId: "d" },
    session: { type: "Session", id: randomUUID(), projectId: "p", runtimeId: "claude", config: {}, kind: "main", readOnly: false, canDelegate: false } };
  const session = await createClaudeDriver().openRemote!(input, env.host, resume);
  onTestFinished(() => session.close());
  const options = vi.mocked(query).mock.calls.at(-1)![0].options!;
  return { ...env, session, options, ...harness(options) };
}

/** 像 CLI 那样依次走 hook、审批和进程内 MCP 服务。 */
function harness(options: Options) {
  const { instance } = options.mcpServers!.host as McpSdkServerConfigWithInstance;
  const replies = new Map<number, (value: any) => void>();
  const transport: any = { start: async () => {}, close: async () => {}, send: async (message: any) => replies.get(message.id)?.(message.result ?? message.error) };
  let id = 0;
  const connected = instance.connect(transport);
  const rpc = async (method: string, params: object) => {
    await connected;
    return new Promise<any>(resolve => {
      replies.set(++id, resolve);
      transport.onmessage({ jsonrpc: "2.0", id, method, params });
    });
  };
  const hook = async (event: "PreToolUse" | "PostToolUse" | "SubagentStart" | "UserPromptSubmit", input: object) => {
    const outputs = await Promise.all(options.hooks![event]!.flatMap(({ hooks }) => hooks.map(run => run({ hook_event_name: event, ...input } as HookInput, undefined, { signal }))));
    return outputs.flatMap(output => "hookSpecificOutput" in output && output.hookSpecificOutput ? [output.hookSpecificOutput as Record<string, any>] : []);
  };
  const use = async (name: string, input: object, more: { permission_mode?: string; agent_id?: string; agent_type?: string } = {}) => {
    const toolUseID = "use" + ++id;
    const [before] = await hook("PreToolUse", { tool_name: "mcp__host__" + name, tool_use_id: toolUseID, tool_input: input, permission_mode: "default", ...more });
    if (before?.permissionDecision === "deny") return { denied: before.permissionDecisionReason };
    if (before?.permissionDecision !== "allow") {
      const decision = await options.canUseTool!("mcp__host__" + name, input as never, { signal, toolUseID, requestId: "r", agentID: more.agent_id,
        suggestions: [{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "mcp__host__" + name }] }] });
      if (decision?.behavior !== "allow") return { denied: decision?.message };
      expect(JSON.stringify(decision)).not.toContain("mcp__");
    }
    return rpc("tools/call", { name, arguments: input, _meta: { "claudecode/toolUseId": toolUseID } });
  };
  return { rpc, hook, use };
}

async function run(session: RuntimeSession, decide: (input: Approval) => string = () => "deny", images?: { path: string; mimeType: string }[]) {
  const asked: Approval[] = [], events: RuntimeEvent[] = [];
  for await (const event of session.sendTurn({ type: "Turn", id: "t", runId: "r", text: "go", config: {}, status: "running", images }, {
    signal, askQuestion: async () => { throw new Error("Unexpected question"); },
    requestPermission: async input => { asked.push(input); return decide(input) as never; },
  })) events.push(event);
  return { asked, events };
}

it("B 的设置、规则和内置文件工具都不加载，只保留登录环境", async () => {
  const config = tempHome();
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  put(join(config, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://gateway" }, apiKeyHelper: "key", hooks: { Stop: [] }, enabledPlugins: { x: true }, permissions: { allow: ["Bash"] } }));
  const { options, place, rpc } = await remote();
  expect(options).toMatchObject({ cwd: place, settingSources: ["project"], strictMcpConfig: true, promptSuggestions: false, allowedTools: [],
    env: { ANTHROPIC_BASE_URL: "http://gateway", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, toolAliases: { Bash: "mcp__host__Bash", Read: "mcp__host__Read" } });
  expect(options.settings).toEqual({ apiKeyHelper: "key", autoMemoryEnabled: false, disableSkillShellExecution: true, plansDirectory: "plans",
    permissions: { deny: ["Read(//?*/**)", "Read(//?*)"] } });
  expect(options.additionalDirectories).toBeUndefined();
  for (const name of ["Read", "Write", "Edit", "Bash", "Grep", "Glob", "NotebookEdit", "Monitor", "EnterWorktree", "Workflow"]) expect(options.tools).not.toContain(name);
  const { tools } = await rpc("tools/list", {});
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["Read", "Write", "Edit", "Bash", "Grep", "Glob"]);
});

it("规则带上级、引用、条件和子目录文件，skill 放进占位目录，用户级规则不带", async () => {
  const { options, cwd, place, use, hook } = await remote(undefined, ({ root, cwd }) => {
    put(join(root, "a/CLAUDE.md"), "PARENT");
    put(join(root, "a/.claude/CLAUDE.md"), "HOME");
    put(join(cwd, "CLAUDE.md"), "ROOT @docs/more.md `@docs/code.md` @docs");
    put(join(cwd, "docs/more.md"), "MORE @../CLAUDE.md");
    put(join(cwd, "docs/code.md"), "CODE");
    put(join(cwd, "AGENTS.md"), "UNUSED");
    put(join(cwd, ".claude/rules/ts.md"), "---\npaths: [\"sub/*.{ts,tsx}\"]\n---\nSCOPED");
    put(join(cwd, "sub/AGENTS.md"), "SUB " + "长".repeat(100));
    put(join(cwd, "sub/a.ts"), "code");
    put(join(cwd, ".claude/skills/demo/SKILL.md"), "---\nname: demo\nhooks: bad\n---\nbody");
  });
  const { append } = options.systemPrompt as { append: string };
  for (const text of ["TENON", "PARENT", "ROOT", "MORE", `Contents of ${cwd}/CLAUDE.md`]) expect(append).toContain(text);
  for (const text of ["HOME", "\nCODE", "UNUSED", "SCOPED", "SUB "]) expect(append).not.toContain(text);
  expect(readFileSync(join(place, ".claude/skills/demo/SKILL.md"), "utf8")).toBe("---\nname: demo\n---\nbody");
  const first = await use("Read", { file_path: join(cwd, "sub/a.ts") });
  expect(first.content[1].text).toMatch(/SCOPED[^]*SUB/);
  expect((await use("Read", { file_path: join(cwd, "sub/a.ts") })).content).toHaveLength(1);
  // 每个子 agent 各附一次。
  expect((await use("Read", { file_path: join(cwd, "sub/a.ts") }, { agent_id: "x" })).content).toHaveLength(2);
  const context = async (agent_type: string) => (await hook("SubagentStart", { agent_id: "x", agent_type })).map(output => output.additionalContext).join("");
  expect(await context("general-purpose")).toContain("ROOT");
  expect(await context("Explore")).toContain(cwd);
  expect(await context("Explore")).not.toContain("ROOT");
});

it("规则引用的项目外文件不加载，规则文件自身是链接时与本机一致", async () => {
  const { options, cwd, use, rpc } = await remote(undefined, ({ root, cwd }) => {
    for (const name of ["ABS", "REL", "LINK", "RULE", "PARENT-REF", "NESTED-REF", "VIA-LINK"]) put(join(root, "out", name), "SECRET-" + name);
    put(join(root, "out/dir/CLAUDE.md"), "SECRET-DIR");
    put(join(root, "out/dir/a.ts"), "code");
    put(join(root, "out/local.md"), "LOCAL @" + join(root, "out/VIA-LINK"));
    put(join(root, "a/CLAUDE.md"), `PARENT @AGENTS.md @${root}/out/PARENT-REF @project/in.md`);
    put(join(root, "a/AGENTS.md"), "SECRET-PARENT-AGENTS");
    put(join(cwd, "CLAUDE.md"), `ROOT @${root}/out/ABS @../../out/REL @link.md @AGENTS.md`);
    put(join(cwd, "in.md"), "INSIDE");
    symlinkSync(join(root, "out/LINK"), join(cwd, "link.md"));
    symlinkSync(join(root, "out/LINK"), join(cwd, "AGENTS.md"));
    symlinkSync(join(root, "out/local.md"), join(cwd, "CLAUDE.local.md"));
    mkdirSync(join(cwd, ".claude/rules"), { recursive: true });
    symlinkSync(join(root, "out/RULE"), join(cwd, ".claude/rules/a.md"));
    put(join(cwd, "sub/CLAUDE.md"), `SUB @${root}/out/NESTED-REF`);
    put(join(cwd, "sub/a.ts"), "code");
    symlinkSync(join(root, "out/dir"), join(cwd, "ldir"));
  });
  const { append } = options.systemPrompt as { append: string };
  for (const text of ["PARENT", "ROOT", "INSIDE", "LOCAL"]) expect(append).toContain(text);
  expect(append).not.toContain("SECRET");
  const nested = JSON.stringify(await use("Read", { file_path: join(cwd, "sub/a.ts") }));
  expect(nested).toContain("SUB");
  expect(nested).not.toContain("SECRET");
  expect(JSON.stringify(await rpc("tools/call", { name: "Read", arguments: { file_path: join(cwd, "ldir/a.ts") } }))).not.toContain("SECRET");
});

it("界面只看到原生工具名、A 的路径和差异，占位路径换成项目路径", async () => {
  let api!: ReturnType<typeof harness>;
  const { session, cwd, place, ...env } = await remote(async function* () {
    const file_path = join(place, "a.ts"), input = { file_path, old_string: "one", new_string: "two" };
    await api.use("Read", { file_path });
    yield { type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "call", name: "Edit", input }] } };
    const { content, _meta } = await api.use("Edit", input);
    yield { type: "user", tool_use_result: { content, _meta }, message: { content: [{ type: "tool_result", tool_use_id: "call", content }] } };
    yield done;
  }, ({ cwd }) => put(join(cwd, "a.ts"), "one\n"));
  api = env;
  const { asked, events } = await run(session, () => "allowOnce");
  const path = join(cwd, "a.ts");
  expect(asked).toMatchObject([{ tool: { title: "Edit", kind: "edit", locations: [{ path }] }, diffs: [{ path, additions: 1, deletions: 1 }], grant: { acceptEdits: true } }]);
  expect(asked[0]!.mcpServerName).toBeUndefined();
  const items = events.flatMap(event => event.type === "ItemAdded" || event.type === "ItemUpdated" ? [event.item] : []).filter(item => item.type === "tool");
  expect(items.at(-1)).toMatchObject({ title: "Edit", kind: "edit", status: "completed", content: [{ type: "diff", path }] });
  expect(JSON.stringify(events)).not.toContain("mcp__");
  expect(JSON.stringify(events)).not.toContain(place);
  expect(readFileSync(path, "utf8")).toBe("two\n");
  expect(readdirSync(place)).toEqual([]);
});

it("各权限档按原生规则放行，符号链接按实际位置判断，会话授权只认同一条命令", async () => {
  let turn!: () => Promise<void>;
  const { session, cwd, root, use, options } = await remote(async function* () { await turn(); yield done; }, ({ root, cwd }) => {
    put(join(cwd, "a.ts"), "one");
    put(join(root, "out/b.ts"), "two");
    put(join(root, "files/1/note.txt"), "attached");
    symlinkSync(join(root, "out"), join(cwd, "link"));
  });
  turn = async () => {
    const allowed = async (name: string, input: object, mode = "default", more = {}) => !("denied" in await use(name, input, { permission_mode: mode, ...more }));
    expect(await allowed("Read", { file_path: join(cwd, "a.ts") })).toBe(true);
    expect(await allowed("Read", { file_path: join(cwd, "a.ts") }, "plan")).toBe(true);
    expect(await allowed("Read", { file_path: join(root, "files/1/note.txt") })).toBe(true);
    expect(await allowed("Grep", { pattern: "x" })).toBe(true);
    expect(await allowed("Read", { file_path: join(cwd, "link/b.ts") })).toBe(false);
    expect(await allowed("Read", { file_path: join(root, "out/b.ts") })).toBe(false);
    expect(await allowed("Glob", { pattern: join(root, "out/*") })).toBe(false);
    const write = (file: string) => ({ file_path: join(cwd, file), content: "x" });
    expect(await allowed("Write", write("n1"))).toBe(false);
    expect(await allowed("Write", write("n1"), "plan")).toBe(false);
    expect(await allowed("Write", write("n1"), "acceptEdits")).toBe(true);
    expect(await allowed("Write", write("link/n"), "acceptEdits")).toBe(false);
    expect(await allowed("Write", write(".git/hooks/n"), "acceptEdits")).toBe(false);
    expect(await allowed("Bash", { command: "touch bad" }, "acceptEdits")).toBe(false);
    expect(await use("Write", write("n2"), { permission_mode: "acceptEdits", agent_id: "x", agent_type: "Explore" })).toMatchObject({ denied: expect.stringContaining("read-only") });
    expect(await allowed("Bash", { command: "echo keep" })).toBe(true);
    expect(await allowed("Bash", { command: "echo keep" })).toBe(true);
    expect(await allowed("Bash", { command: "echo keep; ls" })).toBe(false);
  };
  const { asked } = await run(session, input => input.tool.command === "echo keep" ? "allowSession" : "deny");
  expect(asked.filter(input => input.tool.command === "echo keep")).toHaveLength(1);
  expect(existsSync(join(cwd, "bad"))).toBe(false);
  const other = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "SendMessage", tool_use_id: "s", tool_input: { to: "other" } } as HookInput, undefined, { signal });
  expect(other).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

it("计划文件留在占位目录且不询问，其他占位路径写到 A", async () => {
  let turn!: () => Promise<void>;
  const { session, cwd, place, use } = await remote(async function* () { await turn(); yield done; });
  turn = async () => {
    await use("Write", { file_path: join(place, "plans/p.md"), content: "plan" }, { permission_mode: "plan" });
    await use("Write", { file_path: join(place, "plans/../p.md"), content: "a" }, { permission_mode: "acceptEdits" });
  };
  expect((await run(session)).asked).toEqual([]);
  expect(readFileSync(join(place, "plans/p.md"), "utf8")).toBe("plan");
  expect(readFileSync(join(cwd, "p.md"), "utf8")).toBe("a");
  expect(existsSync(join(place, "p.md"))).toBe(false);
});

it("断线后工具明确报错，不在 B 上执行", async () => {
  const { host, use, place, rpc } = await remote();
  host.close();
  const call = (name: string, input: object) => rpc("tools/call", { name, arguments: input });
  for (const [name, input] of [["Bash", { command: "touch here" }], ["Write", { file_path: join(place, "here"), content: "" }], ["Read", { file_path: "x" }]] as const) {
    expect(await call(name, input)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("disconnected") }] });
  }
  expect(readdirSync(place)).toEqual([]);
  // 无法判断路径时不放行，由审批和工具调用处理。
  await expect(use("Read", { file_path: "x" })).rejects.toThrow(/No active Claude turn/);
});

it("父 agent 回复后，后台子 agent 继续用工具并请求审批", async () => {
  let api!: ReturnType<typeof harness>;
  const { session, cwd, ...env } = await remote(async function* () {
    yield { type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { prompt: "work", run_in_background: true } }] } };
    yield { type: "system", subtype: "task_started", tool_use_id: "agent", task_id: "child", task_type: "local_agent", is_backgrounded: true };
    yield done;
    const input = { command: "touch from-child; pwd" };
    yield { type: "assistant", parent_tool_use_id: "agent", message: { id: "c", content: [{ type: "tool_use", id: "x", name: "mcp__host__Bash", input }] } };
    const { content } = await api.use("Bash", input, { agent_id: "child", agent_type: "general-purpose" });
    yield { type: "user", parent_tool_use_id: "agent", message: { content: [{ type: "tool_result", tool_use_id: "x", content }] } };
    yield { type: "system", subtype: "task_notification", task_id: "child", tool_use_id: "agent", status: "completed", result: "finished" };
  });
  api = env;
  const { asked, events } = await run(session, () => "allowOnce");
  expect(asked).toMatchObject([{ route: "agent", tool: { title: "Bash", kind: "execute", cwd } }]);
  expect(existsSync(join(cwd, "from-child"))).toBe(true);
  expect(events).toContainEqual(expect.objectContaining({ type: "ChildEnded", id: "agent", status: "completed", result: "finished" }));
});

it("续接沿用原生会话和占位目录，图片从 A 读取，PDF 作为文档交给模型", async () => {
  const sent: SDKUserMessage[] = [];
  const { session, options, cwd, root, place, rpc, hook } = await remote(async function* (prompts) {
    for await (const prompt of prompts) { sent.push(prompt); yield done; }
  }, ({ root, cwd }) => {
    put(join(root, "files/1/a.png"), "png");
    put(join(cwd, "a.pdf"), "pdf");
  }, "native");
  expect(session.nativeSessionId).toBe("native");
  expect(options).toMatchObject({ resume: "native", cwd: place });
  expect(vi.mocked(getSessionInfo)).toHaveBeenCalledWith("native", { dir: place });
  await run(session, undefined, [{ path: join(root, "files/1/a.png"), mimeType: "image/png" }]);
  expect(sent[0]!.message.content).toMatchObject([{ type: "text" }, { type: "image", source: { data: Buffer.from("png").toString("base64") } }]);
  await rpc("tools/call", { name: "Read", arguments: { file_path: join(cwd, "a.pdf") }, _meta: { "claudecode/toolUseId": "pdf" } });
  expect(await hook("PostToolUse", { tool_use_id: "pdf" })).toMatchObject([{ updatedToolOutput: [{ type: "document", source: { data: Buffer.from("pdf").toString("base64") } }] }]);
});
