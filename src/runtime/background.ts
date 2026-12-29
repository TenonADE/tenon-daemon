import { checkCancelled, fail, RequestError } from "../core/errors.js";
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

// 保留完整命令供悬停查看，标题跳过 shell 外壳和开头的准备语句。
export function commandName(command: string) {
  const text = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-[li]*c\s+(['"])([\s\S]*)\1$/.exec(command)?.[2] ?? command;
  const parts = text.match(/(?:'[^']*'|"[^"]*"|\\.|[^'"\\;&\n])+/g);
  return parts?.map(part => part.trim()).find(part => part && !/^(?:#|(?:cd|export|set)(?:\s|$)|\w+=\S+$)/.test(part)) || text.trim() || "Command";
}
