import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Logs, logging } from "../src/logging/index.js";
import { proxySettings } from "../src/paths.js";
import { localAcpDrivers } from "../src/runtime/acp/index.js";
import { localClaudeDrivers } from "../src/runtime/claude/index.js";
import { localCodexDrivers } from "../src/runtime/codex/index.js";
import { agentEnv } from "../src/runtime/discovery.js";
import type { OpenSession, RuntimeDriver } from "../src/runtime/driver.js";
import { updateCli } from "../src/runtime/maintenance.js";
import { localPiDrivers } from "../src/runtime/pi/index.js";
import { useSystemProxy } from "../src/runtime/proxy.js";
import { useCli } from "./cli.js";
import { tempHome, testProject } from "./helpers.js";

const names = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(name => [name, name.toLowerCase()]);

beforeEach(() => {
  for (const name of names) vi.stubEnv(name, undefined);
});
afterEach(() => {
  useSystemProxy(() => false);
  vi.unstubAllEnvs();
});

const off = `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 0
}
`;

const on = (host = "127.0.0.1", port = 7890) => `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : 10.0.0.0/8
    3 : intra.example.com
    4 : localhost
  }
  ExcludeSimpleHostnames : 0
  HTTPEnable : 1
  HTTPPort : ${port}
  HTTPProxy : ${host}
  HTTPSEnable : 1
  HTTPSPort : ${port}
  HTTPSProxy : ${host}
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : ${host}
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSProxy : scoped.example.com
    }
  }
}
`;

/** 假的 scutil，输出随 set 改变。CLI 自己的设置目录指向空目录，不读本机的。 */
function system(output: string, enabled = () => true) {
  const home = tempHome();
  const file = join(home, "output"), scutil = join(home, "scutil"), calls = join(home, "calls");
  const set = (text: string) => writeFileSync(file, text);
  const script = (body: string) => writeFileSync(scutil, `#!/bin/sh\necho "$@" >> '${calls}'\n${body}\n`, { mode: 0o700 });
  set(output);
  script(`cat '${file}'`);
  // macOS 首次运行新文件要先检查，机器繁忙时会超过读取时限。
  spawnSync(scutil);
  writeFileSync(calls, "");
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  useSystemProxy(enabled, scutil);
  return { home, scutil, set, script, calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

it("系统代理转成大小写两份变量，例外列表换成 CLI 认得的写法", () => {
  const { calls } = system(on());
  const env = agentEnv("codex");
  const expected = {
    HTTP_PROXY: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:7890", ALL_PROXY: "socks5://127.0.0.1:7891",
    NO_PROXY: "localhost,127.0.0.1,::1,.local,169.254.0.0/16,10.0.0.0/8,intra.example.com",
  };
  for (const [name, value] of Object.entries(expected)) {
    expect(env[name]).toBe(value);
    expect(env[name.toLowerCase()]).toBe(value);
    expect(process.env[name]).toBeUndefined();
  }
  expect(env.PATH).toBe(process.env.PATH);
  expect(calls()).toEqual(["--proxy"]);
});

it("只开一种代理时只加对应的变量，保留用户自己的 NO_PROXY", () => {
  system("<dictionary> {\n  HTTPEnable : 0\n  HTTPPort : 1\n  HTTPProxy : old\n  HTTPSEnable : 1\n  HTTPSPort : 8443\n  HTTPSProxy : proxy.example.com\n}\n");
  const env = agentEnv("grok", { no_proxy: "corp.example.com" });
  expect(env).toEqual({ HTTPS_PROXY: "http://proxy.example.com:8443", https_proxy: "http://proxy.example.com:8443",
    NO_PROXY: "localhost,127.0.0.1,::1,corp.example.com", no_proxy: "localhost,127.0.0.1,::1,corp.example.com" });
});

it.each(["HTTP_PROXY", "https_proxy", "ALL_PROXY"])("环境里已有 %s 时完全以它为准，不读系统代理", name => {
  const { calls } = system(on());
  vi.stubEnv(name, "http://own:1");
  expect(agentEnv("codex")).toBe(process.env);
  expect(calls()).toEqual([]);
});

it("Claude 和 Pi 自己的设置里已有代理时不盖掉，其他 Agent 不受影响", () => {
  const { home, calls } = system(on());
  const write = (settings: object) => writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
  write({ env: { HTTPS_PROXY: "http://own:1" } });
  expect(agentEnv("claude")).toBe(process.env);
  write({ httpProxy: "http://own:1" });
  expect(agentEnv("pi")).toBe(process.env);
  expect(calls()).toEqual([]);
  expect(agentEnv("claude").HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  expect(agentEnv("codex").HTTPS_PROXY).toBe("http://127.0.0.1:7890");
});

it("开关默认打开，关闭后不带，CLI 可以查询和修改并保留其他配置", async () => {
  const home = tempHome();
  const file = join(home, "config.json");
  const { calls } = system(on(), () => proxySettings(file).system);
  const cli = useCli(home);
  for (const name of names) vi.stubEnv(name, undefined);
  expect(await cli("proxy", "status")).toEqual({ system: true });
  expect(agentEnv("codex").HTTPS_PROXY).toBeDefined();
  await cli("project", "add", home);
  expect(await cli("proxy", "set", "--system", "off")).toEqual({ system: false });
  expect((await cli("project", "list")).projects).toHaveLength(1);
  expect(agentEnv("codex")).toBe(process.env);
  expect(calls()).toHaveLength(1);
  expect(await cli("proxy", "set", "--system", "on")).toEqual({ system: true });
  expect(agentEnv("codex").HTTPS_PROXY).toBeDefined();
  await expect(cli("proxy", "set", "--system", "maybe")).rejects.toThrow("Expected on or off");
});

it("系统代理中途开关，下一次启动跟着变", () => {
  const { set } = system(off);
  expect(agentEnv("codex")).toBe(process.env);
  set(on());
  expect(agentEnv("codex").HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  set(on("127.0.0.1", 6152));
  expect(agentEnv("codex").HTTPS_PROXY).toBe("http://127.0.0.1:6152");
  set(off);
  expect(agentEnv("codex")).toBe(process.env);
});

it("读取失败、超时或看不懂时按没有代理处理", () => {
  const { scutil, set, script } = system("garbage");
  expect(agentEnv("codex")).toBe(process.env);
  set(on());
  script("exit 1");
  expect(agentEnv("codex")).toBe(process.env);
  script("exec /bin/sleep 30");
  const start = performance.now();
  expect(agentEnv("codex")).toBe(process.env);
  expect(performance.now() - start).toBeLessThan(5000);
  rmSync(scutil);
  expect(agentEnv("codex")).toBe(process.env);
});

// 假 CLI 只记下收到的代理就退出，用来确认每种启动都经过同一处。
function agents() {
  const dir = tempHome();
  const log = join(dir, "launches");
  for (const name of ["claude", "codex", "pi", "agy", "grok", "cursor-agent"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $HTTPS_PROXY $https_proxy" >> '${log}'\nexit 1\n`, { mode: 0o700 });
  }
  const drivers = [...localClaudeDrivers(dir), ...localCodexDrivers(dir), ...localPiDrivers(dir), ...localAcpDrivers(dir)];
  const launches = () => {
    const lines = readFileSync(log, "utf8").trim().split("\n");
    rmSync(log);
    return [...new Set(lines)];
  };
  return { dir, drivers, launches };
}

const attempt = (work: unknown) => Promise.resolve(work).catch(() => {});

function opening(driver: RuntimeDriver): OpenSession {
  const project = testProject();
  return { project, signal: AbortSignal.timeout(20_000), session: { type: "Session", id: randomUUID(), projectId: project.id,
    runtimeId: driver.harness, kind: "main", readOnly: false, canDelegate: true, config: {} } };
}

it("各 Agent 的探测、会话、续接、额度、命名、命令清单和更新都带上代理，日志里没有密码", async () => {
  system(on("user:s3cret@127.0.0.1"));
  const { dir, drivers, launches } = agents();
  const home = tempHome();
  const logs = await new Logs(home).start();
  await logs.status(true);
  const url = "http://user:s3cret@127.0.0.1:7890";
  await logging.run(logs, async () => {
    for (const driver of drivers) {
      const input = opening(driver);
      const { signal, project } = input;
      const runtime = { type: "Runtime", id: driver.harness, harness: driver.harness } as Parameters<typeof updateCli>[0];
      const work: Record<string, () => unknown> = {
        discover: () => driver.discover!(signal),
        start: () => driver.startSession(input),
        resume: () => driver.resumeSession!(input, randomUUID()),
        commands: () => driver.listCommands?.(project.path, signal),
        external: () => driver.listExternalSessions?.(project.path, signal),
        assist: () => driver.generateAssist?.({ model: "a/b", instructions: "i", data: "d", cwd: dir, signal } as never),
        ...(driver.harness !== "cursor-agent" && { quota: () => driver.capabilities.refreshQuota && driver.refreshQuota?.(signal),
          update: () => updateCli(runtime, driver.cli!()!, signal) }),
      };
      const seen: string[] = [];
      for (const [name, run] of Object.entries(work)) {
        await attempt((async () => run())());
        try { seen.push(...launches().map(line => `${name}: ${line}`)); } catch { /* 这种能力不启动进程 */ }
      }
      expect(seen.map(line => line.split(": ")[0]), driver.harness).toEqual(expect.arrayContaining(["discover", "start"]));
      for (const line of seen) expect(line).toMatch(new RegExp(` ${url} ${url}$`));
    }
  });
  await logs.close();
  const written = readdirSync(join(home, "logs")).map(name => readFileSync(join(home, "logs", name), "utf8")).join("");
  expect(written).not.toBe("");
  expect(written).not.toContain("s3cret");
}, 60_000);

it("没有系统代理时各 Agent 照旧启动", async () => {
  system(off);
  const { drivers, launches } = agents();
  for (const driver of drivers) {
    await attempt(driver.startSession(opening(driver)));
    expect(launches()).toEqual([expect.stringMatching(/^[\w-]+$/)]);
  }
}, 60_000);
