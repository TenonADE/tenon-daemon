import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GetPluginAsset, PluginAsset, PluginContext, PluginManifest } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { inside } from "./install.js";

// Base64 加外壳后不超过 1 MiB 的帧上限，与附件一致。
const chunkBytes = 512 * 1024;

const webEntries = ({ contributes: { panels = [], pages = [] } }: PluginManifest) =>
  [...panels, ...pages].flatMap(view => view.entry ?? []);

export function findView({ contributes: { panels = [], pages = [], cards = [] } }: PluginManifest, viewId: string, web: boolean) {
  const view = [...panels, ...pages, ...cards.map(card => ({ ...card, kind: "native" as const }))].find(view => view.id === viewId);
  if (!view || (view.kind === "web") !== web) fail("NotFound", `Unknown ${web ? "web" : "native"} view: ${viewId}`);
  return view;
}

export function checkContext(view: ReturnType<typeof findView>, context: PluginContext) {
  const requires = "requires" in view ? view.requires : undefined;
  if (requires === "session" && !context.sessionId) fail("InvalidArguments", "This view requires a session");
  if (requires === "project" && !context.cwd) fail("InvalidArguments", "This view requires a project on this computer");
}

/** 只读声明过的界面目录。链接安装的目录随时可能变化，每次都按真实路径核对。 */
export async function readAsset(root: string, manifest: PluginManifest, { path, offset = 0 }: GetPluginAsset): Promise<PluginAsset> {
  const directory = webEntries(manifest).map(dirname).find(directory => path.startsWith(directory + "/"));
  if (!directory) fail("Forbidden", "Path outside plugin interface");
  let file: string;
  try {
    const base = await realpath(root);
    const ui = await realpath(join(base, directory));
    file = await realpath(join(base, path));
    if (!inside(base, ui) || !inside(ui, file)) fail("Forbidden", "Path outside plugin interface");
    // 先确认是普通文件，打开管道会一直等待。
    if (!(await stat(file)).isFile()) fail("NotFound", "Unknown plugin asset");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code!)) fail("NotFound", "Unknown plugin asset");
    throw error;
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    if (offset > size) fail("InvalidArguments", "Offset exceeds asset size");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(chunkBytes, size - offset)), 0, undefined, offset);
    return { type: "PluginAsset", path, offset, size, data: buffer.toString("base64", 0, bytesRead) };
  } finally {
    await handle.close();
  }
}

function unique(items: { id: string }[], label: string) {
  if (new Set(items.map(item => item.id)).size !== items.length) fail("InvalidPlugin", `Duplicate ${label} ID`);
}

/** Schema 管不到的跨字段规则。 */
export function checkManifest(manifest: PluginManifest) {
  const { actions = [], panels = [], cards = [], pages = [], openers = [], usageHistory: _, ...others } = manifest.contributes;
  unique(actions, "action");
  for (const action of actions) unique(action.fields, "field");
  unique([...panels, ...cards, ...pages], "view");
  for (const { panel } of openers) {
    if (!panels.some(({ id, kind }) => id === panel && kind === "web")) fail("InvalidPlugin", "Opener requires a web panel: " + panel);
  }
  // 平时不启动的插件不能承担打开界面以外的职责。概览卡片一直显示，会让进程常驻。查询用量只是权限，不要求运行。
  if (manifest.activation && (cards.length || Object.keys(others).length)) {
    fail("InvalidPlugin", "On-demand plugins can only contribute panels, pages, openers, actions and usageHistory");
  }
}
