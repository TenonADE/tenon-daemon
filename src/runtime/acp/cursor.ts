import type { RuntimeModel } from "@tenonade/protocol";
import { object, string, type Fields, type Launch } from "../stdio.js";
import { createAcpDriver } from "./client.js";
import { modelOptions } from "./config.js";
import { refreshCursorQuota } from "./cursor-quota.js";

// 切模型会改写 CLI 偏好。目录扩展直接给出每个模型各自的参数和默认值。
function cursorModels({ models }: Fields): RuntimeModel[] {
  if (!Array.isArray(models)) throw new Error("Invalid Cursor model catalog");
  return models.map(row => {
    const id = string(row?.value);
    if (!id || !Array.isArray(row.configOptions)) throw new Error("Invalid Cursor model");
    return { id, label: string(row.name) ?? id, optionDescriptors: modelOptions(row.configOptions, ["reasoning_effort", "fast"]) };
  });
}

export function createCursorDriver(command = "cursor-agent", launch?: Launch) {
  return createAcpDriver({
    harness: "cursor", command, launch, args: ["--trust", "acp"],
    capabilities: { resume: true, planMode: true, plan: false, contextCompaction: false,
      usageReport: false, checkCliUpdate: false, updateCli: false },
    refreshQuota: refreshCursorQuota,
    clientMeta: { parameterizedModelPicker: true },
    catalog: { method: "cursor/list_available_models", models: cursorModels },
    initialize(info) {
      return { version: string(object(info.agentInfo).version), access: { defaultMode: "agent" } };
    },
  });
}
