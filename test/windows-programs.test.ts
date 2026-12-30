import { expect, it } from "vitest";
import { windowsBinaries, windowsPath } from "../src/runtime/stdio.js";

it("Windows 保留已有 PATH 的顺序，探测官方目录、用户自定义 npm 前缀和 WinGet 链接", () => {
  const env = { Path: '"D:\\My tools";.;relative;D:\\Other', LOCALAPPDATA: "D:\\Local", APPDATA: "D:\\Roaming",
    CODEX_INSTALL_DIR: "D:\\Codex", npm_config_prefix: "D:\\中文 npm", ProgramFiles: "C:\\Program Files" };
  expect(windowsPath(env, "D:\\User").split(";")).toEqual(["D:\\My tools", "D:\\Other", "D:\\Codex", "D:\\中文 npm",
    "D:\\Local\\Programs\\OpenAI\\Codex\\bin", "D:\\User\\.local\\bin", "D:\\Roaming\\npm",
    "D:\\Local\\Microsoft\\WinGet\\Links", "C:\\Program Files\\nodejs"]);
});

it("用 npm 安装的 Agent 也直接找原生程序，不能把 .cmd 或 .ps1 当成可执行文件", () => {
  for (const name of ["codex", "claude"]) {
    const choices = windowsBinaries(name);
    expect(choices[0]).toBe(name + ".exe");
    expect(choices.some(file => file.startsWith("node_modules/"))).toBe(true);
    expect(choices.every(file => file.endsWith(".exe"))).toBe(true);
  }
  expect(windowsBinaries("D:\\工具\\codex.exe")).toEqual(["D:\\工具\\codex.exe"]);
});
