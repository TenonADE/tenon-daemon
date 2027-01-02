import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { packIncremental, stageIncremental, treeDigest } from "../src/update/mac-incremental.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tenon-parts-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "Tenon.app");
  const shell = join(app, "Contents/Frameworks/Electron Framework.framework");
  const modules = join(app, "Contents/Resources/daemon/node_modules");
  mkdirSync(shell, { recursive: true });
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(app, "Contents/Frameworks/Helper"), "new helper");
  writeFileSync(join(shell, "engine"), "binary", { mode: 0o755 });
  symlinkSync("engine", join(shell, "current"));
  writeFileSync(join(modules, "library"), "dependency");
  writeFileSync(join(app, "Contents/Resources/app.asar"), "new");
  const installed = join(root, "installed");
  cpSync(app, installed, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(installed, "Contents/Resources/app.asar"), "old");
  writeFileSync(join(installed, "Contents/Frameworks/Helper"), "old helper");
  const stage = mkdtempSync(join(root, "stage-"));
  const fetch = vi.fn(async (asset: { name: string }, file: string, _offset: number, _total: number) => {
    copyFileSync(join(root, asset.name), file);
  });
  const verify = vi.fn(async (path: string) => {
    if (await treeDigest(path) !== await treeDigest(app)) throw new Error("Wrong result");
  });
  return { root, app, shell, installed, stage, fetch, verify };
}

it("树摘要覆盖文件、空目录、权限和链接文本，不展开符号链接", async () => {
  const { root, shell } = fixture();
  const original = await treeDigest(shell);
  chmodSync(join(shell, "engine"), 0o644);
  expect(await treeDigest(shell)).not.toBe(original);
  chmodSync(join(shell, "engine"), 0o755);
  expect(await treeDigest(shell)).toBe(original);
  mkdirSync(join(shell, "new"));
  expect(await treeDigest(shell)).not.toBe(original);
  rmSync(join(shell, "new"), { recursive: true });
  rmSync(join(shell, "current"));
  symlinkSync("../other", join(shell, "current"));
  const changed = await treeDigest(shell);
  expect(changed).not.toBe(original);
  writeFileSync(join(root, "Tenon.app/Contents/Frameworks/other"), "not included");
  expect(await treeDigest(shell)).toBe(changed);
});

const mac = it.runIf(process.platform === "darwin");
mac.each([false, true])("只下载变化的组件，重组后再验签，依赖变化 %s", async changed => {
  const { root, installed, stage, fetch, verify } = fixture();
  const part = await packIncremental(root);
  if (changed) writeFileSync(join(installed, "Contents/Resources/daemon/node_modules/library"), "old library");
  const before = await treeDigest(installed);
  expect(await stageIncremental(part, installed, stage, fetch, verify)).toBe(true);
  expect(await treeDigest(installed)).toBe(before);
  expect(await treeDigest(join(stage, "Tenon.app"))).toBe(part.appSha256);
  expect(readdirSync(stage)).toEqual(["Tenon.app"]);
  expect(fetch.mock.calls.map(([file]) => file.name)).toEqual(changed ? [part.patch.name, part.modules.name] : [part.patch.name]);
  const total = part.patch.size + (changed ? part.modules.size : 0);
  expect(fetch.mock.calls.map(call => call.slice(2))).toEqual(changed ? [[0, total], [part.patch.size, total]] : [[0, total]]);
  expect(verify).toHaveBeenCalledOnce();
});

mac("旧清单、非固定文件名和框架不匹配时不发出组件请求", async () => {
  const { root, installed, stage, fetch, verify } = fixture();
  const part = await packIncremental(root);
  for (const data of [undefined, {}, { ...part, patch: { ...part.patch, name: "../app.zip" } }, { ...part, modules: null }]) {
    expect(await stageIncremental(data, installed, stage, fetch, verify)).toBe(false);
  }
  writeFileSync(join(installed, "Contents/Frameworks/Electron Framework.framework/extra"), "unexpected file");
  expect(await stageIncremental(part, installed, stage, fetch, verify)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(readdirSync(stage)).toEqual([]);
});

mac("网络中断、大小或摘要不符、整树错误、签名或版本失败均清理现场并允许回退", async () => {
  const { root, installed, stage, fetch, verify } = fixture();
  const before = await treeDigest(installed);
  const part = await packIncremental(root);
  const fail = async (data = part) => {
    expect(await stageIncremental(data, installed, stage, fetch, verify)).toBe(false);
    expect(readdirSync(stage)).toEqual([]);
    expect(await treeDigest(installed)).toBe(before);
  };
  fetch.mockRejectedValueOnce(new Error("offline"));
  await fail();
  await fail({ ...part, patch: { ...part.patch, size: part.patch.size + 1 } });
  await fail({ ...part, patch: { ...part.patch, sha256: "0".repeat(64) } });
  await fail({ ...part, appSha256: "0".repeat(64) });
  expect(verify).not.toHaveBeenCalled();
  verify.mockRejectedValueOnce(new Error("bad signature"));
  await fail();
  expect(verify).toHaveBeenCalledOnce();
});

mac("即使组件自身校验通过也不往链接指向的外部目录填入依赖", async () => {
  const { root, app, installed, stage, fetch, verify } = fixture();
  const part = await packIncremental(root);
  const outside = join(root, "outside");
  mkdirSync(outside);
  const entry = join(app, "Contents/Resources/daemon");
  rmSync(entry, { recursive: true });
  symlinkSync(outside, entry);
  const file = join(root, part.patch.name);
  const { execFileSync } = await import("node:child_process");
  execFileSync("/usr/bin/tar", ["-czf", file, "--exclude", "Tenon.app/Contents/Frameworks/Electron Framework.framework", "Tenon.app"], { cwd: root });
  const content = readFileSync(file);
  part.patch = { name: part.patch.name, size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  expect(await stageIncremental(part, installed, stage, fetch, verify)).toBe(false);
  expect(existsSync(join(outside, "node_modules"))).toBe(false);
  expect(readdirSync(stage)).toEqual([]);
  expect(verify).not.toHaveBeenCalled();
});
