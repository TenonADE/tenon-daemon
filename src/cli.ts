#!/usr/bin/env node
import { program } from "./cli/commands.js";
import { RequestError } from "./core/errors.js";

delete process.env.ELECTRON_RUN_AS_NODE;
// Electron 自带的 Node 会让 commander 按 Electron 的规则切参数，这里固定按 node 解析。
program().parseAsync(process.argv, { from: "node" }).catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(error instanceof RequestError ? JSON.stringify(error.detail) : message);
  process.send?.(message);
  process.exitCode = 1;
});
