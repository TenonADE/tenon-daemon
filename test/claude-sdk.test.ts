import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cachedClaudeSdk, integrity, version } from "../src/runtime/claude/sdk.js";
import { tempHome } from "./helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("下载版本和校验值与开发依赖、锁文件一致", () => {
  const name = "@anthropic-ai/claude-agent-sdk";
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  expect(manifest.dependencies[name]).toBeUndefined();
  expect(manifest.devDependencies[name]).toBe(version);
  const lock = readFileSync("pnpm-lock.yaml", "utf8");
  expect(lock).toContain(`'${name}':\n        specifier: ${version}\n        version: ${version}(`);
  expect(lock).toContain(`'${name}@${version}':\n    resolution: {integrity: ${integrity}}`);
});

it("没有 CLI 时不下载，并发探测共用下载，校验失败保留旧版并允许重试", async () => {
  const home = tempHome();
  vi.stubEnv("TENON_HOME", home);
  vi.stubEnv("no_proxy", "*");
  const download = vi.fn().mockResolvedValueOnce(new Response("invalid"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", download);
  const binary = join(home, "claude");
  await expect(cachedClaudeSdk(binary)).rejects.toThrow("CLI not installed");
  expect(download).not.toHaveBeenCalled();
  writeFileSync(binary, "", { mode: 0o700 });
  const root = join(home, "claude-agent-sdk");
  const old = join(root, "0.1.0");
  mkdirSync(old, { recursive: true });
  const results = await Promise.allSettled([cachedClaudeSdk(binary), cachedClaudeSdk(binary)]);
  for (const result of results) expect(result).toMatchObject({
    status: "rejected", reason: { message: expect.stringContaining("integrity mismatch") },
  });
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]![0]).toBe(`https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${version}.tgz`);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(root, version))).toBe(false);
  await expect(cachedClaudeSdk(binary)).rejects.toThrow("HTTP 503");
  expect(download).toHaveBeenCalledTimes(2);

  const directory = join(root, version);
  mkdirSync(directory);
  writeFileSync(join(directory, "sdk.mjs"), "export const query = () => {}");
  expect((await cachedClaudeSdk(binary)).query).toBeTypeOf("function");
  expect(existsSync(old)).toBe(false);
  expect(download).toHaveBeenCalledTimes(2);
});
