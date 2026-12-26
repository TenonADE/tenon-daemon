import { hash } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { isAbsolute } from "node:path";

export function versionOf(stat: BigIntStats) {
  return hash("sha256", [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/"));
}

/** 只在本机原生驱动收到读图完成时记下文件身份，后续同路径的其他文件不能继承权限。 */
export function imageVersion(path: unknown) {
  if (typeof path !== "string" || !isAbsolute(path)) return;
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.isFile()) return versionOf(file);
  } catch { /* 工具返回之前临时文件可能已经清理。 */ }
}
