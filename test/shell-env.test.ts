import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadShellEnv } from "../src/cli/shell-env.js";

let root: string;
const before = { ...process.env };
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tenon-shell-")); });
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function shell(body: string) {
  const file = join(root, "shell");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

it("带上登录 shell 的变量，去掉会话自身和内部变量，忽略其他输出", async () => {
  process.env.TENON_HOME = "/keep";
  const output = vi.spyOn(console, "error");
  await loadShellEnv(shell(`echo welcome
export PATH="/custom/bin:/usr/bin:/bin" T_PROXY="http://a=b" T_LINES="1
2" TENON_HOME=/other ELECTRON_X=1 OLDPWD=/old SHLVL=9
eval "$2"
echo bye`));
  expect(process.env).toMatchObject({ T_PROXY: "http://a=b", T_LINES: "1\n2", TENON_HOME: "/keep" });
  expect(process.env.ELECTRON_X).toBeUndefined();
  expect(process.env.OLDPWD).toBe(before.OLDPWD);
  expect(process.env.SHLVL).toBe(before.SHLVL);
  const path = process.env.PATH!.split(":");
  expect(path[0]).toBe("/custom/bin");
  expect(path).toContain(join(homedir(), ".local/share/mise/shims"));
  expect(path.filter(item => item === "/usr/bin")).toHaveLength(1);
  expect(output).not.toHaveBeenCalled();
});

it.each([
  ["超时", "export T_SECRET=hidden; /bin/sleep 30", 300, "Timed out"],
  ["提前退出", "export T_SECRET=hidden; echo $T_SECRET; exit 1", 5000, "Shell exited without output"],
])("%s时用现有环境继续，日志不含变量值", async (_name, body, timeout, reason) => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  process.env.PATH = "/only/bin";
  await loadShellEnv(shell(body), timeout);
  expect(process.env.T_SECRET).toBeUndefined();
  expect(process.env.PATH!.startsWith("/only/bin:")).toBe(true);
  const path = process.env.PATH!.split(":");
  for (const dir of ["/opt/homebrew/bin", join(homedir(), ".claude/local"), join(homedir(), ".gemini/bin")]) expect(path).toContain(dir);
  expect(output.mock.calls).toEqual([[`Could not load the login shell environment: ${reason}`]]);
});
