import { Ajv, type ValidateFunction } from "ajv";
import type { Injection, PluginManifest, PluginTool } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { estimate } from "../core/history.js";
import { definitions, wrongNames } from "../mcp/tools.js";

const validators = new WeakMap<PluginTool, ValidateFunction>();

export function validateTool(tool: PluginTool) {
  let validate = validators.get(tool);
  if (!validate) {
    try {
      validate = new Ajv({ ownProperties: true, strict: false }).compile(tool.inputSchema);
      if ("$async" in validate) throw new Error();
    } catch {
      fail("InvalidPlugin", "Invalid input schema: " + tool.name);
    }
    validators.set(tool, validate);
  }
  return validate;
}

/** 参数不对时的说明，没问题时返回 undefined。 */
export function argumentError(tool: PluginTool, args: Record<string, unknown>) {
  const validate = validateTool(tool);
  if (validate(args)) return;
  const [error] = validate.errors ?? [];
  return wrongNames(tool.inputSchema, args) ?? `Invalid arguments: ${[error?.instancePath, error?.message].filter(Boolean).join(" ")}`;
}

export function checkTools(manifests: PluginManifest[]) {
  const names = new Set(definitions(true, true, false, true, true, true, true, true, true).map(tool => tool.name));
  names.add("tenon_guide");
  for (const manifest of manifests) {
    for (const tool of manifest.contributes.session?.tools ?? []) {
      if (names.has(tool.name)) fail("InvalidPlugin", "Duplicate tool name: " + tool.name);
      names.add(tool.name);
      validateTool(tool);
    }
  }
}

export function pluginInjections({ id, contributes: { session } }: PluginManifest): Injection[] {
  const source = "plugin:" + id;
  const items = (session?.tools ?? []).map(tool => ({
    source, kind: "mcpTool", name: tool.name, estimatedTokens: estimate(JSON.stringify(tool)),
  }));
  if (session?.instructions) items.push({
    source, kind: "prompt", name: "instructions", estimatedTokens: estimate(session.instructions),
  });
  return items;
}

export const estimatedTokens = (manifest: PluginManifest) =>
  pluginInjections(manifest).reduce((sum, item) => sum + item.estimatedTokens, 0);
