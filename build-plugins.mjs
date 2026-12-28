import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

// 内置插件的唯一名单，daemon 直接加载这里收录的包。
// 单仓开发可以不检出插件。发行构建显式要求全部内置插件，且仅收录本次构建的包。
const builtins = join(import.meta.dirname, "dist", "builtins");
await rm(builtins, { recursive: true, force: true });
for (const id of ["files", "git", "memory", "requests", "super-agent", "terminal", "usage"]) {
  const cwd = join(import.meta.dirname, "..", "plugins", id);
  if (!existsSync(join(cwd, "package.json")) && !process.argv.includes("--required")) continue;
  const windows = process.platform === "win32";
  execFileSync(windows ? "cmd.exe" : "pnpm", windows ? ["/d", "/c", "pnpm build"] : ["build"], { cwd, stdio: "inherit" });
  await cp(join(cwd, "package"), join(builtins, id), { recursive: true });
}
