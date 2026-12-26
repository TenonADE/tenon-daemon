import { diffLines } from "diff";
import type { DiffContent, ToolItem } from "@tenonade/protocol";

export interface Patch {
  oldStart: number;
  newStart: number;
  lines: string[];
}

function diff(path: string): DiffContent {
  return { type: "diff", path, hunks: [], additions: 0, deletions: 0, truncated: false };
}

export function fileDiff(path: string, oldText: string, newText: string): DiffContent {
  const lines = (text: string) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
  return { ...diff(path), oldText, newText, additions: lines(newText), deletions: lines(oldText),
    hunks: [{ oldStart: 1, newStart: 1, oldText, newText }] };
}

// 前后都是整份文件，只有变更行参与计数。超大编辑限制比较量，避免占满 daemon 事件循环。
export function textDiff(path: string, oldText: string, newText: string): DiffContent {
  if (!oldText || !newText) return fileDiff(path, oldText, newText);
  const content: DiffContent = { type: "diff", path, oldText, newText, additions: 0, deletions: 0, hunks: [], truncated: false };
  const changes = diffLines(oldText, newText, { maxEditLength: 4096, timeout: 100 });
  if (!changes) return { ...content, truncated: true };
  let oldStart = 1, newStart = 1;
  let hunk: DiffContent["hunks"][number] | undefined;
  for (const part of changes) {
    if (!part.added && !part.removed) {
      oldStart += part.count;
      newStart += part.count;
      hunk = undefined;
      continue;
    }
    if (!hunk) {
      hunk = { oldStart, newStart, oldText: "", newText: "" };
      content.hunks.push(hunk);
    }
    if (part.added) {
      hunk.newText += part.value;
      content.additions += part.count;
      newStart += part.count;
    } else {
      hunk.oldText += part.value;
      content.deletions += part.count;
      oldStart += part.count;
    }
  }
  return content;
}

/** 单个文件改动前后的差异，before 为 null 表示新建。改动过大没有比较完时返回 undefined，行数和正文都不可信。 */
export function changeDiff(path: string, before: string | null, after: string): DiffContent | undefined {
  const { oldText: _old, newText: _new, ...diff } = before === null ? fileDiff(path, "", after) : textDiff(path, before, after);
  if (diff.truncated) return;
  // 整文件正文已在分段里。空的 oldText 只用来标明这是新文件。
  return before === null ? { ...diff, oldText: "" } : diff;
}

export function toolDiffs({ content }: Pick<ToolItem, "content">) {
  const diffs = content.filter(block => block.type === "diff");
  return diffs.length ? diffs : undefined;
}

// 超过单帧上限时只留路径和计数。
export function compactDiff(content: DiffContent): DiffContent {
  return { ...content, oldText: undefined, newText: undefined, hunks: [], truncated: true };
}

// SDK 的 structuredPatch 与 unified diff 共用计数规则。上下文只推进行号，不算增删。
export function patchDiff(path: string, patches: Patch[]): DiffContent {
  const result = diff(path);
  for (const patch of patches) {
    let oldStart = Math.max(1, patch.oldStart), newStart = Math.max(1, patch.newStart);
    let oldText = "", newText = "";
    const flush = () => {
      if (!oldText && !newText) return;
      result.hunks.push({ oldStart, newStart, oldText, newText });
      oldStart += oldText.split("\n").length - Number(oldText.endsWith("\n"));
      newStart += newText.split("\n").length - Number(newText.endsWith("\n"));
      oldText = newText = "";
    };
    for (const [index, line] of patch.lines.entries()) {
      const text = line.slice(1) + (patch.lines[index + 1]?.startsWith("\\ ") ? "" : "\n");
      if (line[0] === "-") {
        oldText += text;
        result.deletions++;
      } else if (line[0] === "+") {
        newText += text;
        result.additions++;
      } else if (line[0] === " ") {
        flush();
        oldStart++;
        newStart++;
      }
    }
    flush();
  }
  return result;
}

export function unifiedDiff(path: string, text: string, kind?: string): DiffContent {
  if (!text.startsWith("@@") && !text.startsWith("diff --git") && !text.startsWith("--- ")) {
    if (kind === "add") return fileDiff(path, "", text);
    if (kind === "delete") return fileDiff(path, text, "");
  }
  const patches: Patch[] = [];
  for (const line of text.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      patches.push({ oldStart: Number(header[1]) + Number(header[2] === "0"),
        newStart: Number(header[3]) + Number(header[4] === "0"), lines: [] });
    } else if (patches.length) patches.at(-1)!.lines.push(line);
    else if (/^[-+]/.test(line) && !/^(\+\+\+|---) /.test(line)) {
      patches.push({ oldStart: 1, newStart: 1, lines: [line] });
    }
  }
  const result = patchDiff(path, patches);
  if (text && !patches.length) result.truncated = true;
  return result;
}

export function turnDiff(text: string): DiffContent[] {
  return text.split(/(?=^diff --git )/m).flatMap(part => {
    const path = /^\+\+\+ (?:b\/)?(?!\/dev\/null)(.+)$/m.exec(part)?.[1] ??
      /^--- (?:a\/)?(.+)$/m.exec(part)?.[1];
    return path ? [unifiedDiff(path, part)] : [];
  });
}
