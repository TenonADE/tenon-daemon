import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

const windows = process.platform === "win32";
if (windows) {
  // 使用 Windows 自带的 .NET Framework 编译器，不要求用户安装编译工具。
  const csc = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const output = join(import.meta.dirname, "dist", "pipe-owner.exe");
  const source = join(import.meta.dirname, "src", "pipe-owner.cs");
  execFileSync(csc, ["/nologo", "/optimize+", "/codepage:65001", "/out:" + output, source], { stdio: "inherit" });
}

// 内置插件的唯一名单，daemon 直接加载这里收录的包。
// 单仓开发可以不检出插件。发行构建显式要求全部内置插件，且仅收录本次构建的包。
const builtins = join(import.meta.dirname, "dist", "builtins");
await rm(builtins, { recursive: true, force: true });
for (const id of ["files", "git", "memory", "requests", "super-agent", "terminal", "usage"]) {
  const cwd = join(import.meta.dirname, "..", "plugins", id);
  if (!existsSync(join(cwd, "package.json")) && !process.argv.includes("--required")) continue;
  execFileSync(windows ? "cmd.exe" : "pnpm", windows ? ["/d", "/c", "pnpm build"] : ["build"], { cwd, stdio: "inherit" });
  await cp(join(cwd, "package"), join(builtins, id), { recursive: true });
}
