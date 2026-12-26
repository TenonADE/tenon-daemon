import { dirname } from "node:path";
import { tenonCommands, type CommandList, type ListCommands } from "@tenonade/protocol";
import type { Logger } from "pino";
import type { NativeCommand } from "../runtime/driver.js";
import { untilAbort } from "../runtime/stdio.js";
import { fail } from "./errors.js";
import type { Runs } from "./runs.js";

const lifetime = 60_000;

function tidy(commands: NativeCommand[]) {
  return commands.map(({ description, ...command }) => ({
    ...command, ...(description?.trim() && { description: description.trim().replace(/\s+/g, " ").slice(0, 300) }),
  }));
}

export class InputCommands {
  // 列举要启动一次 harness。短时间内反复打开菜单时复用结果。
  private readonly native = new Map<string, { at: number; commands: Promise<NativeCommand[]> }>();

  constructor(private readonly runs: Runs, private readonly shutdown: AbortSignal, private readonly logger: Logger) {}

  async list({ sessionId, projectId, runtimeId }: ListCommands, signal: AbortSignal): Promise<CommandList> {
    const session = sessionId === undefined ? undefined : this.runs.store.session(sessionId);
    const runtime = session?.runtimeId ?? runtimeId;
    const cwd = session ? this.runs.projectRoot(session)
      // 不选项目的任务在数据目录下另建私有目录，此时还没有创建。
      : projectId === undefined ? dirname(this.runs.config)
      : this.runs.projects().find(p => p.id === projectId)?.path ?? fail("NotFound", "Unknown project");
    const commands: CommandList["commands"] = [
      ...tenonCommands.map(name => ({ source: "tenon" as const, name })), ...this.plugins()];
    // 远程执行的 harness 在另一台电脑上，本机的命令对它无效。
    if (!runtime || session?.remote) return { type: "CommandList", commands };
    try {
      commands.push(...await untilAbort(this.discover(runtime, cwd), AbortSignal.any([signal, AbortSignal.timeout(10_000)])));
      return { type: "CommandList", commands };
    } catch (err) {
      signal.throwIfAborted();
      this.logger.warn({ err, runtimeId: runtime }, "List native commands failed");
      return { type: "CommandList", commands, incomplete: true };
    }
  }

  private discover(runtimeId: string, cwd: string) {
    const { driver } = this.runs.registry.get(runtimeId);
    if (!driver.listCommands) return this.opened(runtimeId, cwd);
    const key = JSON.stringify([runtimeId, cwd]);
    const cached = this.native.get(key);
    if (cached && Date.now() - cached.at < lifetime) return cached.commands;
    const commands = driver.listCommands(cwd, AbortSignal.any([this.shutdown, AbortSignal.timeout(60_000)])).then(tidy);
    this.native.set(key, { at: Date.now(), commands });
    commands.catch(() => this.native.delete(key));
    return commands;
  }

  /** 只有新建会话才能列出命令的 harness，读同一目录里已打开会话的清单，不为列举留下空会话。 */
  private async opened(runtimeId: string, cwd: string) {
    const live = [...this.runs.live.values()].find(({ run, native }) => run.runtimeId === runtimeId && !run.peerId &&
      native.alive !== false && native.nativeCommands && this.runs.projectRoot(this.runs.store.session(run.sessionId)) === cwd);
    return tidy(live?.native.nativeCommands ?? []);
  }

  private plugins() {
    return this.runs.plugins.list().filter(p => p.enabled).flatMap(({ manifest: { id, contributes } }) =>
      (contributes.commands ?? []).map(({ name, description, argumentHint }) => ({
        source: "plugin" as const, name: id + ":" + name, text: "/" + id + ":" + name, description, argumentHint, pluginId: id,
      })));
  }

  /** 把开头的插件命令换成正文。历史仍记录用户输入的原文。 */
  expand(text: string) {
    const [, pluginId, name, input] = /^\/([\w.-]+):([\w.-]+)(?:\s+([^]*))?$/.exec(text) ?? [];
    const plugin = this.runs.plugins.list().find(p => p.enabled && p.manifest.id === pluginId);
    const command = plugin?.manifest.contributes.commands?.find(item => item.name === name);
    return command ? command.prompt + (input ? "\n\n" + input : "") : text;
  }
}
