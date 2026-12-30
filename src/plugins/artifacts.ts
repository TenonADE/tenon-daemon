import type { PluginManifest } from "@tenonade/protocol";

const text = { type: "string", minLength: 1 };
const path = { ...text, maxLength: 4096 };
const artifactId = { ...text, maxLength: 128 };
const positive = { type: "integer", minimum: 1 };

export const artifacts: PluginManifest = {
  id: "artifacts", name: { zh: "产物", en: "Artifacts" },
  description: {
    zh: "把 Agent 生成的 HTML 页面与画布保存为带版本的全局产物，支持跨项目引用和预览。",
    en: "Save HTML pages and canvases as versioned global artifacts you can preview and reference across projects.",
  },
  version: "1.0.0", api: 1, entry: "builtin.js",
  contributes: { session: { tools: [
    {
      name: "publish_artifact",
      description: "Publish HTML or a canvas. Supply title for a new artifact or artifactId to append a version. Directory entry defaults to index.html. Pass a local file or directory path; bytes are copied by Tenon into an immutable snapshot. Do not rely on localStorage in sandboxed HTML.",
      inputSchema: { type: "object", required: ["path"], additionalProperties: false,
        properties: { path, title: { ...text, maxLength: 200 }, entry: path, artifactId, projectId: text } },
    },
    {
      name: "list_artifacts",
      description: "Find local artifacts across projects by title or project, newest first.",
      inputSchema: { type: "object", required: [], additionalProperties: false,
        properties: { query: { type: "string" }, projectId: text, limit: positive } },
    },
    {
      name: "read_artifact",
      description: "List files in a version (latest by default), or pass a path to read UTF-8 text or binary metadata.",
      inputSchema: { type: "object", required: ["artifactId"], additionalProperties: false,
        properties: { artifactId, version: positive, path } },
    },
  ] } },
};
