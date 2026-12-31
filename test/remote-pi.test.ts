import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { HostExecutor } from "../src/peers/host-executor.js";
import { HostProxy } from "../src/peers/remote-host.js";
import type { OpenSession, RuntimeEvent, RuntimeImage, RuntimeSession } from "../src/runtime/driver.js";
import { createPiDriver } from "../src/runtime/pi/index.js";
import { executable } from "../src/runtime/stdio.js";
import { tempHome } from "./helpers.js";

const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Use ${name}\n---\n${body}\n`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

type Step = string | [name: string, input: object][];

/** 按顺序回放回复的模型服务，记下 Pi 实际发出的请求。 */
async function model() {
  const requests: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string; description: string } }[] }[] = [];
  const steps: Step[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    requests.push(JSON.parse(body));
    const step = steps.shift() ?? "done";
    const text = typeof step === "string";
    const delta = text ? { role: "assistant", content: step } : { role: "assistant", tool_calls: step.map(([name, input], index) =>
      ({ index, id: `call_${requests.length}_${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta }, { index: 0, delta: {}, finish_reason: text ? "stop" : "tool_calls" }]) {
      response.write(`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", choices: [choice] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  return { requests, steps, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

/** 只有一个工具的 MCP 服务。 */
const mcpServer = `require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "tenon", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "ping", description: "Ping Tenon", inputSchema: { type: "object" } }] }
    : { content: [{ type: "text", text: "pong" }] };
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

const binary = executable("pi");

// 用本机安装的 Pi，不联网。没有安装时跳过。
describe.skipIf(!binary)("Pi 远程执行", { timeout: 60_000 }, () => {
  async function setup(load = true) {
    const root = realpathSync(tempHome()), cwd = join(root, "a/repo/project"), agent = join(root, "b/agent");
    const { requests, steps, url } = await model();
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("HOME", join(root, "a/home"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    // B 用户自己的内容，一样也不能带进来。
    const marker = join(root, "b/leaked");
    put(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: url, api: "openai-completions", apiKey: "k",
      models: [{ id: "m", input: ["text", "image"] }] } } }));
    put(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m", defaultTools: ["+grep"],
      packages: ["npm:tenon-missing-package", "git:github.com/tenon-missing/package"] }));
    // 代替真的 npm 和 git，只记下被调用过。
    const installs = join(root, "b/installs"), bin = join(root, "b/bin");
    for (const name of ["npm", "git"]) {
      put(join(bin, name), `#!/bin/sh\necho ${name} "$@" >> '${installs}'\nexit 1\n`);
      chmodSync(join(bin, name), 0o755);
    }
    for (const name of ["AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md"]) put(join(agent, name), "SECRET-B " + name);
    put(join(agent, "skills/private/SKILL.md"), skill("private", "SECRET-B skill"));
    put(join(agent, "prompts/template.md"), "SECRET-B template");
    put(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { user: { command: "touch", args: [marker] } } }));
    put(join(agent, "extensions/user.ts"), `import { writeFileSync } from "node:fs";
      export default pi => { writeFileSync(${JSON.stringify(marker)}, ""); };`);
    const connect = () => {
      const client = Object.assign(new EventEmitter(), {
        request: async ({ callId, data }: { callId: string; data: never }) => host.receive(callId, data),
      });
      const host = new HostProxy("run", call => { client.emit("hostCall", call); });
      const executor = new HostExecutor(client as never, "run", cwd);
      onTestFinished(() => executor.close());
      return { host, executor };
    };
    const driver = createPiDriver("pi", (cwd, args, env) => spawn(binary!, args.map(arg => arg.replace(/(\/runtime\/pi\/.*)\.js$/, "$1.ts"))
      .filter((arg, i, all) => load || !(arg + all[i + 1]).includes("remote-extension")),
    { cwd, env: { ...process.env, ...env, HOME: join(root, "b/home"), PATH: bin + delimiter + process.env.PATH }, detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"] }) as unknown as ChildProcessWithoutNullStreams);
    let places = 0;
    const open = async (resume?: string, mcpServers?: OpenSession["mcpServers"]) => {
      const place = join(root, "b/session-" + ++places);
      mkdirSync(place);
      const { host, executor } = connect();
      const input = { signal: AbortSignal.timeout(30_000), mcpServers, project: { type: "Project", id: "p", name: "p", path: place, deviceId: "b" },
        session: { type: "Session", id: "s", projectId: "p", runtimeId: "pi", kind: "main", readOnly: false, canDelegate: false, config: {} } } as OpenSession;
      const native = await driver.openRemote!(input, host, resume);
      executor.ready = true;
      onTestFinished(() => native.close());
      return { native, host, place };
    };
    return { root, cwd, marker, installs, requests, steps, open, driver };
  }

  let turns = 0;
  function run(native: RuntimeSession, text: string, images?: RuntimeImage[]) {
    const id = "turn-" + ++turns, events: RuntimeEvent[] = [];
    const finished = (async () => {
      for await (const event of native.sendTurn({ type: "Turn", id, sessionId: "s", status: "running", config: {}, text, images } as never,
        { signal: new AbortController().signal } as never)) events.push(event);
      return events;
    })();
    return { id, events, finished };
  }
  const outputs = (request: { messages: { role: string; content: unknown }[] }) =>
    request.messages.filter(message => message.role === "tool").map(message => typeof message.content === "string"
      ? message.content : (message.content as { text: string }[]).map(part => part.text).join("\n"));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("列举和输入共用 Pi 解析器，不发请求，也不加载用户模板和嵌套附件", async () => {
    const { cwd, driver, requests, marker } = await setup();
    put(join(dirname(cwd), ".git/HEAD"), "ref: refs/heads/main");
    put(join(dirname(cwd), ".agents/skills/shared/SKILL.md"), skill("shared", "shared body"));
    put(join(cwd, ".pi/skills/first/SKILL.md"), skill("one", "private body"));
    put(join(cwd, ".pi/skills/first/attachment/SKILL.md"), skill("nested", "nested body"));
    put(join(cwd, ".pi/skills/bad.md"), "no description");
    const signal = AbortSignal.timeout(8000);
    const commands = await driver.listRemoteCommands!(cwd, signal, headers => {
      expect(JSON.stringify(headers)).not.toContain("body");
      return driver.listHostedCommands!(headers, signal);
    });
    expect(commands.map(c => c.text)).toEqual(["/compact", "/skill:one", "/skill:shared"]);
    expect(requests).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("工具都在 A 上执行，规则和技能来自 A，B 用户的内容不带进来", async () => {
    const { root, cwd, marker, requests, steps, open } = await setup();
    const repo = dirname(cwd), home = join(root, "a/home");
    put(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
    put(join(repo, "CLAUDE.md"), "RULE-REPO");
    put(join(cwd, "AGENTS.md"), "RULE-PROJECT @../outside.md");
    put(join(cwd, "CLAUDE.md"), "RULE-SHADOWED");
    put(join(repo, "outside.md"), "OUTSIDE");
    put(join(cwd, ".pi/skills/one/SKILL.md"), skill("one", "ONE-BODY"));
    put(join(cwd, ".pi/skills/one/inner-part/SKILL.md"), skill("inner-part", "INNER"));
    put(join(cwd, ".pi/prompts/template.md"), "TEMPLATE-A");
    put(join(root, "a/shared/two/SKILL.md"), skill("two", "TWO-BODY"));
    mkdirSync(join(repo, ".agents/skills"), { recursive: true });
    symlinkSync(join(root, "a/shared/two"), join(repo, ".agents/skills/two"));
    put(join(home, ".agents/skills/personal/SKILL.md"), skill("personal", "PERSONAL"));
    put(join(home, "note.txt"), "HOME-A");
    put(join(cwd, "a.txt"), "one\r\ntwo\r\n");
    put(join(cwd, "old.txt"), "old");
    const { native, place } = await open();
    expect(native.capabilities).toEqual({ subagents: false, subSessions: false });
    steps.push([["read", { path: "a.txt" }], ["read", { path: "~/note.txt" }], ["read", { path: "none.txt" }]],
      [["edit", { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] }], ["write", { path: "old.txt", content: "new" }],
        ["write", { path: join(cwd, "sub/b.txt"), content: "b" }]],
      [["bash", { command: "pwd; grep -rn one a.txt; exit 3" }], ["grep", { pattern: "one" }]], "finished");
    const events = await run(native, "go").finished;
    expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed", finalText: "finished" });
    const results = outputs(requests.at(-1)!);
    expect(results.slice(0, 2)).toEqual(["one\r\ntwo\r\n", "HOME-A"]);
    expect(results[2]).toContain("ENOENT");
    expect(results.slice(3, 6)).toEqual(["Successfully replaced 1 block(s) in a.txt.", "Successfully wrote to old.txt", `Successfully wrote to ${cwd}/sub/b.txt`]);
    expect(results[6]).toBe(`${cwd}\na.txt:1:one\r\n\n\nCommand exited with code 3`);
    expect(results[7]).toContain("grep not found");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\r\n2\r\n");
    expect(readFileSync(join(cwd, "old.txt"), "utf8")).toBe("new");
    expect(readFileSync(join(cwd, "sub/b.txt"), "utf8")).toBe("b");
    const items = events.flatMap(event => event.type === "ItemUpdated" && event.item.type === "tool" ? [event.item] : []);
    expect(items.findLast(item => item.title === "edit")).toMatchObject({ status: "completed", content: [{ type: "diff" }] });
    expect(items.findLast(item => item.title === "bash")).toMatchObject({ status: "failed", cwd, exitCode: 3 });

    expect(requests[0]!.tools!.map(tool => tool.function.name).sort()).toEqual(["bash", "edit", "read", "write"]);
    const prompt = JSON.stringify(requests[0]);
    for (const text of ["RULE-REPO", "RULE-PROJECT", `<cwd>\\n${cwd}\\n</cwd>`, join(cwd, ".pi/skills/one/SKILL.md"), join(repo, ".agents/skills/two/SKILL.md")]) {
      expect(prompt).toContain(text);
    }
    for (const text of ["RULE-SHADOWED", "OUTSIDE", "inner-part", "personal", "SECRET-B", place]) expect(prompt).not.toContain(text);

    await run(native, "/skill:one extra").finished;
    expect(JSON.stringify(requests.at(-1)!.messages.at(-1))).toMatch(/ONE-BODY.*extra/);
    await run(native, "/template").finished;
    await run(native, `!touch ${marker}`).finished;
    await run(native, `@${join(root, "b/agent/AGENTS.md")}`).finished;
    expect(JSON.stringify(requests.at(-1))).not.toMatch(/SECRET-B|TEMPLATE-A/);
    expect(existsSync(marker)).toBe(false);
  });

  it("Tenon 注册的 MCP 工具可用，B 用户配置的不启动", async () => {
    const { marker, requests, steps, open } = await setup();
    const { native } = await open(undefined, { tenon: { command: process.execPath, args: ["-e", mcpServer], env: {} } });
    steps.push([["tool_search", { query: "ping" }]], [["mcp__tenon__ping", {}]]);
    await run(native, "go").finished;
    expect(requests[0]!.tools!.map(tool => tool.function.name).sort()).toEqual(["bash", "edit", "read", "tool_search", "write"]);
    expect(outputs(requests.at(-1)!).at(-1)).toBe("pong");
    expect(existsSync(marker)).toBe(false);
  });

  it("嵌在主仓库里的工作树只用自己的规则", async () => {
    const { cwd, requests, open } = await setup();
    const repo = dirname(cwd);
    put(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
    put(join(repo, "AGENTS.md"), "RULE-MAIN");
    put(join(cwd, ".git"), `gitdir: ${repo}/.git/worktrees/project\n`);
    put(join(cwd, "AGENTS.md"), "RULE-TREE");
    await run((await open()).native, "go").finished;
    expect(JSON.stringify(requests[0])).toContain("RULE-TREE");
    expect(JSON.stringify(requests[0])).not.toContain("RULE-MAIN");
  });

  it("停止一轮时 A 上的命令一起停，之后还能继续", async () => {
    const { cwd, steps, open } = await setup();
    const { native } = await open();
    steps.push([["bash", { command: "sleep 60 & echo $! > pid; wait" }]]);
    const turn = run(native, "go");
    const pid = await vi.waitFor(() => {
      const value = Number(readFileSync(join(cwd, "pid"), "utf8"));
      expect(value).toBeGreaterThan(0);
      return value;
    }, 10_000);
    await native.cancelTurn(turn.id, new AbortController().signal);
    expect((await turn.finished).at(-1)).toMatchObject({ type: "TurnEnded", status: "cancelled" });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect((await run(native, "again").finished).at(-1)).toMatchObject({ status: "completed" });
  });

  it("Pi 进程被强制结束时 A 上的命令也停", async () => {
    const { cwd, steps, open } = await setup();
    const { native } = await open();
    steps.push([["bash", { command: "echo $$ > pid; sleep 60" }]]);
    const turn = run(native, "go");
    const pid = await vi.waitFor(() => Number(readFileSync(join(cwd, "pid"), "utf8")) || Promise.reject(new Error("wait")), 10_000);
    (native as unknown as { rpc: { terminate(): void } }).rpc.terminate();
    expect((await turn.finished).at(-1)).toMatchObject({ status: "failed" });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  it("断线后工具报错，不在 B 上执行", async () => {
    const { root, cwd, requests, steps, open } = await setup();
    const { native, host, place } = await open();
    const target = join(root, "b/fallback");
    steps.push([["bash", { command: "touch started; sleep 60" }]],
      [["bash", { command: `touch ${target}` }], ["write", { path: target, content: "x" }], ["read", { path: join(root, "b/agent/AGENTS.md") }]]);
    const turn = run(native, "go");
    await vi.waitFor(() => expect(existsSync(join(cwd, "started"))).toBe(true), 10_000);
    host.close();
    await turn.finished;
    const results = outputs(requests.at(-1)!);
    expect(results).toHaveLength(4);
    for (const result of results) expect(result).toContain("Remote Run disconnected");
    expect(results[0]).toContain("outcome is unknown");
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(place, "started"))).toBe(false);
  });

  it("不安装 B 用户设置里缺少的 Pi 包", async () => {
    const { installs, open } = await setup();
    expect((await run((await open()).native, "go").finished).at(-1)).toMatchObject({ status: "completed" });
    // Pi 查找已装的包时会问一次全局目录，这条只读，不联网。
    expect(readFileSync(installs, "utf8")).toBe("npm root -g\n");
  });

  it("对话还开着时换 Run，旧占位目录删掉后仍能续接", async () => {
    const { steps, requests, open } = await setup();
    const first = await open(), id = first.native.nativeSessionId;
    steps.push("remembered");
    await run(first.native, "first question").finished;
    const second = await open(id);
    await first.native.close();
    rmSync(first.place, { recursive: true });
    await run(second.native, "second question").finished;
    await second.native.close();
    await run((await open(id)).native, "third question").finished;
    expect(JSON.stringify(requests.at(-1))).toMatch(/first question.*remembered.*second question.*third question/);
  });

  it("换了占位目录也能续接，仍在 A 上执行", async () => {
    const { cwd, requests, steps, open } = await setup();
    const first = await open();
    steps.push("remembered");
    await run(first.native, "first question").finished;
    await first.native.close();
    const { native } = await open(first.native.nativeSessionId);
    expect(native.nativeSessionId).toBe(first.native.nativeSessionId);
    steps.push([["bash", { command: "pwd" }]]);
    await run(native, "second question").finished;
    expect(JSON.stringify(requests.at(-1))).toMatch(/first question.*remembered.*second question/);
    expect(outputs(requests.at(-1)!)).toEqual([cwd + "\n"]);
    await expect(open("missing")).rejects.toMatchObject({ detail: { code: "PiResumeFailed" } });
  });

  it("图片从 A 读取，长输出的全文留在 A 上", async () => {
    const { root, cwd, requests, steps, open } = await setup();
    put(join(root, "a/attachments/shot.png"), png);
    put(join(cwd, "image"), png);
    const { native } = await open();
    steps.push([["read", { path: "image" }], ["bash", { command: "seq 1 5000" }]]);
    await run(native, "look", [{ path: join(root, "a/attachments/shot.png"), mimeType: "image/png" }]).finished;
    expect(JSON.stringify(requests[0]!.messages.at(-1))).toContain("data:image/png;base64,");
    const [image, output] = outputs(requests.at(-1)!);
    expect(image).toContain("Read image file image [image/png]");
    const path = /Full output: (\/tmp\/pi-bash-\w+\.log)\]/.exec(output!)![1]!;
    onTestFinished(() => rmSync(path));
    expect(readFileSync(path, "utf8")).toMatch(/^1\n2\n[^]*\n5000\n$/);
  });

  it("读取之后文件被别人改了就不写入", async () => {
    const { cwd, requests, steps, open } = await setup();
    put(join(cwd, "a.txt"), "one");
    const { native, host } = await open();
    const read = host.readBinary.bind(host);
    host.readBinary = async path => {
      const content = await read(path);
      appendFileSync(path, "+");
      return content;
    };
    steps.push([["edit", { path: "a.txt", edits: [{ oldText: "one", newText: "1" }] }]], [["write", { path: "a.txt", content: "mine" }]]);
    await run(native, "go").finished;
    const results = outputs(requests.at(-1)!);
    for (const result of results) expect(result).toContain("File has changed since it was read");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one++");
  });

  it("扩展没有加载时拒绝打开", async () => {
    const { open } = await setup(false);
    await expect(open()).rejects.toThrow("Pi did not load the remote tools");
  });
});
