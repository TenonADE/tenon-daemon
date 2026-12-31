import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { service } from "../src/cli/service.js";

function setup(platform: NodeJS.Platform) {
  const userHome = mkdtempSync(join(tmpdir(), "tenon-service-"));
  roots.push(userHome);
  const home = join(userHome, ".tenon");
  let loaded = false;
  const run = vi.fn((command: string, ...args: string[]) => {
    if (args[0] === "bootstrap") loaded = true;
    if (args[0] === "bootout") loaded = false;
    return {
      code: args[0] === "print" && !loaded ? 113 : 0,
      output: command === "loginctl" ? "no" : "state = running", error: "",
    };
  });
  return { userHome, home, platform, uid: 501, run, node: "/my node/bin/node", cli: "/a&b/$cli.js", path: "/a%:/bin", nodeEnv: {} };
}

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("更新 systemd 用户服务，未启用 linger 时仅提示", async () => {
  const env = setup("linux");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { file } = await service("install", env);
  expect(file).toBe(join(env.userHome, ".config/systemd/user/tenon-daemon.service"));
  const content = readFileSync(file, "utf8");
  expect(content).toContain('ExecStart=":/my node/bin/node" "/a&b/$cli.js" daemon start --shell-env\n');
  expect(content).toContain('Environment="PATH=/a%%:/bin"');
  expect(content).toContain(`Environment="TENON_HOME=${env.home}"`);
  expect(content).toContain("Restart=on-failure");
  expect(content).toContain("WantedBy=default.target");
  expect(env.run.mock.calls.slice(1)).toEqual([
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", "tenon-daemon.service"],
    ["loginctl", "show-user", "501", "--property=Linger", "--value"],
  ]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("loginctl enable-linger $USER"));
  await service("install", { ...env, path: "/updated" });
  expect(readFileSync(file, "utf8")).toContain("PATH=/updated");
  expect(env.run).toHaveBeenCalledWith("systemctl", "--user", "restart", "tenon-daemon.service");
  expect(await service("status", env)).toMatchObject({ running: true, logs: join(env.home, "logs") });
  await service("uninstall", env);
  expect(env.run).toHaveBeenCalledWith("systemctl", "--user", "disable", "--now", "tenon-daemon.service");
  expect(existsSync(file)).toBe(false);
});

it("LaunchAgent 按 TENON_HOME 隔离并在重装前卸载", async () => {
  const env = setup("darwin");
  const base = await service("status", env);
  expect(base.file).toBe(join(env.userHome, "Library/LaunchAgents/com.tenonade.daemon.plist"));
  env.home = join(env.userHome, "a&b");
  const { file } = await service("install", env);
  expect(file).not.toBe(base.file);
  expect(readFileSync(file, "utf8")).toContain("<string>start</string><string>--shell-env</string>");
  expect((await service("status", { ...env, home: join(env.userHome, "other") })).file).not.toBe(file);
  const content = readFileSync(file, "utf8");
  expect(content).toContain("<string>/my node/bin/node</string><string>/a&amp;b/$cli.js</string><string>daemon</string><string>start</string>");
  expect(content).toContain("<key>RunAtLoad</key><true/>");
  expect(content).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/>");
  expect(content).toContain("<key>PATH</key><string>/a%:/bin</string>");
  expect(content).toContain(`<key>TENON_HOME</key><string>${env.userHome}/a&amp;b</string>`);
  expect(content).not.toMatch(/StandardOutPath|StandardErrorPath|daemon\.log/);
  await service("install", env);
  expect(env.run.mock.calls.map(call => call[1])).toEqual(["bootstrap", "print", "bootout", "print", "bootstrap"]);
  expect(await service("status", env)).toMatchObject({ installed: true, running: true, logs: join(env.home, "logs") });
  await service("uninstall", env);
  await service("uninstall", env);
  expect(await service("status", env)).toMatchObject({ installed: false, running: false });
  writeFileSync(file, "unrelated");
  await expect(service("uninstall", env)).rejects.toThrow("File not created by tenon service");
  await expect(service("install", env)).rejects.toThrow("File not created by tenon service");
  expect(readFileSync(file, "utf8")).toBe("unrelated");
});

it("只改登录项时不碰 launchd，Electron 自带的 Node 要带上环境变量", async () => {
  const env = { ...setup("darwin"), nodeEnv: { ELECTRON_RUN_AS_NODE: "1" } };
  const { file } = await service("install", env, true);
  expect(readFileSync(file, "utf8")).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
  // 默认目录不传给会话里的命令。
  expect(readFileSync(file, "utf8")).not.toContain("TENON_HOME");
  await service("install", { ...env, node: "/moved/node" }, true);
  expect(readFileSync(file, "utf8")).toContain("<string>/moved/node</string>");
  writeFileSync(file, "unrelated");
  await expect(service("uninstall", env, true)).rejects.toThrow("File not created by tenon service");
  rmSync(file);
  await service("install", env, true);
  await service("uninstall", env, true);
  expect(existsSync(file)).toBe(false);
  expect(env.run).not.toHaveBeenCalled();
  await expect(service("install", setup("linux"), true)).rejects.toThrow("only macOS");
});

it("拒绝 root、Windows 和无 systemd 的 Linux", async () => {
  const env = setup("linux");
  await expect(service("install", { ...env, uid: 0 })).rejects.toThrow("root");
  await expect(service("install", { ...env, platform: "win32" })).rejects.toThrow("win32");
  expect(env.run).not.toHaveBeenCalled();
  env.run.mockReturnValue({ code: 1, error: "No bus", output: "" });
  await expect(service("install", env)).rejects.toThrow("tenon daemon start");
  expect(existsSync(join(env.userHome, ".config"))).toBe(false);
});
