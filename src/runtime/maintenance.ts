import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Runtime, RuntimeUpdateInfo } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { maxFrameBytes } from "../wire.js";
import { cliVersion, probeEnv, runCli } from "./discovery.js";
import { object, string } from "./stdio.js";

// 地址、程序和参数由内置驱动固定。instructions 仅供展示，绝不解析或执行。
const sources = new Map([
  ["claude", "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest"],
  ["codex", "https://registry.npmjs.org/@openai%2fcodex/latest"],
  ["pi", "https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest"],
  ["agy", "https://antigravity.google/api/releases.json"],
]);

function updateArgs(name: string) {
  if (name === "pi") return ["update", "self"];
  if (["agy", "claude", "codex", "grok"].includes(name)) return ["update"];
}

export function installation(path?: string) {
  if (path) {
    try { return realpathSync(path); } catch { return; }
  }
}

function newer(current: string, latest: string) {
  const parse = (version: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
    if (!match) throw new Error("Invalid CLI version");
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? 0 : 1];
  };
  const a = parse(current), b = parse(latest);
  const index = a.findIndex((n, i) => n !== b[i]);
  return index >= 0 && a[index]! < b[index]!;
}

export async function checkUpdate(runtime: Runtime, binary: string, signal: AbortSignal): Promise<RuntimeUpdateInfo> {
  const { harness, id: runtimeId } = runtime;
  try {
    let currentVersion: string | undefined;
    let latestVersion: string | undefined;
    let manual = !runtime.capabilities.updateCli;
    if (harness === "grok") {
      const { stdout } = await runCli(binary, ["update", "--check", "--json"], {
        signal, timeout: 15_000, env: probeEnv(harness),
      });
      const result = JSON.parse(stdout);
      if (result.error) throw new Error("Grok check failed");
      currentVersion = string(result.currentVersion);
      latestVersion = string(result.latestVersion);
      manual ||= result.installer !== "internal";
    } else {
      const url = sources.get(harness);
      if (!url) throw new Error("Unknown CLI");
      currentVersion = await cliVersion(binary, harness, signal);
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      if (!response.ok) throw new Error("Version lookup failed");
      const result = object(await response.json());
      latestVersion = string(harness === "agy" ? object(object(result.latest).cli).version : result.version);
    }
    if (!currentVersion || !latestVersion) throw new Error("Missing CLI version");
    const available = newer(currentVersion, latestVersion);
    const args = manual ? undefined : updateArgs(harness);
    return { type: "RuntimeUpdateInfo", runtimeId, currentVersion, latestVersion,
      canUpdate: !!args && available, method: args ? "native" : "manual",
      instructions: args ? [harness, ...args].join(" ") : "请使用安装 " + harness + " 时的包管理器手动更新。" };
  } catch {
    fail("RuntimeUpdateCheckFailed", "Could not determine current and latest " + harness + " versions");
  }
}

// 安装期间持续排空管道，达到上限后只计数，不因输出过大杀掉安装进程。
function capture(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= maxFrameBytes) chunks.push(chunk);
  });
  return () => {
    if (size > maxFrameBytes) fail("FrameTooLarge", "Update error exceeds 1 MiB");
    return Buffer.concat(chunks).toString("utf8");
  };
}

export async function updateCli(runtime: Runtime, binary: string) {
  const args = updateArgs(runtime.harness);
  if (!args) fail("RuntimeUpdateFailed", "Unknown CLI updater");
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  const stdout = capture(child.stdout), stderr = capture(child.stderr);
  const result = await new Promise<string | undefined>(resolve => {
    child.once("error", error => resolve(error.message));
    child.once("close", (code, signal) => resolve(code === 0 ? undefined : runtime.harness + " update exited (" + (signal ?? code) + ")"));
  });
  if (result) fail("RuntimeUpdateFailed", stderr() || stdout() || result);
}
