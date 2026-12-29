import { checkCancelled, fail, RequestError } from "../core/errors.js";
import type { BackgroundTask } from "@tenonade/protocol";
import type { RuntimeSession } from "./driver.js";

export async function stopBackgroundTask(native: RuntimeSession | undefined, id: string, signal: AbortSignal) {
  const task = native?.backgroundTasks?.find(task => task.id === id);
  if (!task) return;
  if (!task.stoppable || !native?.stopBackgroundTask) fail("InvalidArguments", "This task cannot be stopped individually");
  try {
    await native.stopBackgroundTask(id, signal);
  } catch (error) {
    if (!native.backgroundTasks?.some(task => task.id === id)) return;
    checkCancelled(signal);
    if (error instanceof RequestError) throw error;
    fail("StopBackgroundTaskFailed", error instanceof Error ? error.message : String(error));
  }
}

// 内联脚本可能很长，整份清单要放得进一帧。只在空白处截断，避免留下半截密文，发起端认不出来。
const clip = (text: string, limit: number) =>
  text.length <= limit ? text : text.slice(0, limit - 1).replace(/\S*$/, "").trimEnd() + "…";
export const clipTasks = (tasks: BackgroundTask[]) => tasks.map(task => ({
  ...task, name: clip(task.name, 200), command: task.command && clip(task.command, 4000),
}));

// 保留完整命令供悬停查看，标题跳过 shell 外壳和开头的准备语句。
export function commandName(command: string) {
  const text = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-[li]*c\s+(['"])([\s\S]*)\1$/.exec(command)?.[2] ?? command;
  const parts = text.match(/(?:'[^']*'|"[^"]*"|\\.|[^'"\\;&\n])+/g);
  return parts?.map(part => part.trim()).find(part => part && !/^(?:#|(?:cd|export|set)(?:\s|$)|\w+=\S+$)/.test(part)) || text.trim() || "Command";
}
