import type { PluginManifest, ResourceReference } from "@tenonade/protocol";

const text = { type: "string", minLength: 1 };
const path = { ...text, maxLength: 4096 };
const positive = { type: "integer", minimum: 1 };

const id = { ...text, maxLength: 128 };
const title = { ...text, maxLength: 200 };
const description = { ...text, maxLength: 4000 };
const quadrant = { type: "string", enum: ["importantUrgent", "importantNotUrgent", "notImportantUrgent", "notImportantNotUrgent"] };
const dueDate = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const status = { type: "string", enum: ["pending", "inProgress", "completed"] };
const nullable = (field: object) => ({ anyOf: [field, { type: "null" }] });

export const workbench: PluginManifest = {
  id: "workbench", name: { zh: "工作台", en: "Workbench" },
  description: {
    zh: "管理待办、笔记和带版本的 HTML 与画布产物，支持跨项目引用。",
    en: "Manage todos, notes and versioned HTML and canvas artifacts across projects.",
  },
  version: "1.0.0", api: 1, entry: "builtin.js",
  contributes: { session: { tools: [
    {
      name: "publish_artifact",
      description: "Publish HTML or a canvas. Supply title for a new artifact or artifactId to append a version. Directory entry defaults to index.html. Pass a local file or directory path; bytes are copied by Tenon into an immutable snapshot. Do not rely on localStorage in sandboxed HTML.",
      inputSchema: { type: "object", required: ["path"], additionalProperties: false,
        properties: { path, title, entry: path, artifactId: id, projectId: text } },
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
        properties: { artifactId: id, version: positive, path } },
    },
    {
      name: "create_todos",
      description: "Only when asked to record todos. projectId: current for this session’s project, an ID, or omit for global.",
      inputSchema: { type: "object", required: ["todos"], additionalProperties: false,
        properties: { todos: { type: "array", minItems: 1, maxItems: 50, items: {
          type: "object", required: ["title"], additionalProperties: false,
          properties: { title, description, projectId: id, quadrant, dueDate, noteId: id },
        } } } },
    },
    {
      name: "list_todos",
      description: "List unfinished todos by default. Pass todoId for details.",
      inputSchema: { type: "object", additionalProperties: false,
        properties: { todoId: id, projectId: id, status, cursor: text } },
    },
    {
      name: "update_todo",
      description: "Edit on request. Mark completed only when actually done. Null clears a field.",
      inputSchema: { type: "object", required: ["todoId"], minProperties: 2, additionalProperties: false,
        properties: { todoId: id, title, status, description: nullable(description), projectId: nullable(id),
          quadrant: nullable(quadrant), dueDate: nullable(dueDate), noteId: nullable(id) } },
    },
    {
      name: "save_note",
      description: "Only when asked to save. Supply markdown or a URL to fetch locally. projectId: current, an ID, or omit for global.",
      inputSchema: { type: "object", additionalProperties: false,
        properties: { title, markdown: { ...text, maxLength: 131072 }, url: path, projectId: id } },
    },
    {
      name: "list_notes",
      description: "Find notes by title or project.",
      inputSchema: { type: "object", additionalProperties: false, properties: { query: text, projectId: id, cursor: id } },
    },
    {
      name: "read_note",
      description: "Read external reference material. Continue at nextOffset.",
      inputSchema: { type: "object", additionalProperties: false, required: ["noteId"],
        properties: { noteId: id, offset: { type: "integer", minimum: 0 } } },
    },
  ] } },
};

const byKind: Record<string, string[]> = {
  todo: ["list_todos", "update_todo"],
  note: ["read_note"],
  artifact: ["read_artifact", "publish_artifact"],
};

export function remoteKinds(refs?: ResourceReference[]) {
  return refs?.filter(ref => ref.pluginId === workbench.id && ref.source).map(ref => ref.kind) ?? [];
}

// Run 按清单对象判断工具是否变化。同一组种类共用一份，不缓存条目和授权。
const subsets = new Map<string, PluginManifest>();

export function remoteWorkbench(kinds: string[]) {
  const names = Object.keys(byKind).filter(kind => kinds.includes(kind)).flatMap(kind => byKind[kind]!);
  if (!names.length) return;
  const key = names.join(",");
  let manifest = subsets.get(key);
  if (!manifest) {
    const tools = workbench.contributes.session!.tools!.filter(tool => names.includes(tool.name));
    manifest = { ...workbench, contributes: { session: { tools } } };
    subsets.set(key, manifest);
  }
  return manifest;
}

export function hasResourceTools(plugins: PluginManifest[], kinds: string[]) {
  const tools = plugins.find(p => p.id === workbench.id)?.contributes.session?.tools;
  return kinds.every(kind => byKind[kind]?.every(name => tools?.some(t => t.name === name)));
}
