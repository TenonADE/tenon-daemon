import { join } from "node:path";
import { expect, it } from "vitest";
import { readFavoriteModels } from "../src/paths.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore, testProject } from "./helpers.js";

it("常用模型存进配置并通知各端，重启后仍在，清空后恢复没勾选的样子", async () => {
  const project = testProject();
  const { call, registry, runtime: { id: runtimeId } } = testCore(new FakeRuntime(), project);
  const seen: (string[] | undefined)[] = [];
  registry.subscribe(({ favoriteModelIds }) => seen.push(favoriteModelIds));
  const save = (modelIds: string[]) => call({ type: "SetFavoriteModels", runtimeId, modelIds });
  const restarted = () => new RuntimeRegistry(project.deviceId, undefined, readFavoriteModels(join(project.path, "config.json"))).register(new FakeRuntime());

  expect(await save(["demo", "gone"])).toMatchObject({ type: "Runtime", id: runtimeId, favoriteModelIds: ["demo", "gone"] });
  expect(restarted().favoriteModelIds).toEqual(["demo", "gone"]);
  await save([]);
  expect(restarted().favoriteModelIds ?? []).toEqual([]);
  expect(seen).toEqual([["demo", "gone"], []]);
  await expect(call({ type: "SetFavoriteModels", runtimeId: "gone", modelIds: [] })).rejects.toThrow();
});
