import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

// 单仓开发可以不检出插件。发行构建显式要求全部内置插件，且仅收录本次构建的包。
for (const id of ["memory", "remote-hand", "super-agent"]) {
  const cwd = join(import.meta.dirname, "..", "plugins", id);
  const target = join(import.meta.dirname, "dist", "builtins", id);
  await rm(target, { recursive: true, force: true });
  if (!existsSync(join(cwd, "package.json")) && !process.argv.includes("--required")) continue;
  execFileSync("pnpm", ["build"], { cwd, stdio: "inherit" });
  await cp(join(cwd, "package"), target, { recursive: true });
}
