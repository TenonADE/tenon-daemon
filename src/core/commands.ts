import { dirname } from "node:path";
import { tenonCommands, type CommandList, type ListCommands, type RemoteTarget } from "@tenonade/protocol";
import type { Logger } from "pino";
import type { NativeCommand, QueryCommands } from "../runtime/driver.js";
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

  async list({ sessionId, projectId, runtimeId, remote }: ListCommands, signal: AbortSignal): Promise<CommandList> {
    const session = sessionId === undefined ? undefined : this.runs.store.session(sessionId);
    // 准备换 Agent 时用会话的工作目录和所选的 Agent。
    const runtime = runtimeId ?? session?.runtimeId;
    const cwd = session ? this.runs.projectRoot(session)
      // 不选项目的任务在数据目录下另建私有目录，此时还没有创建。
      : projectId === undefined ? undefined
      : this.runs.projects().find(p => p.id === projectId)?.path ?? fail("NotFound", "Unknown project");
    const commands: CommandList["commands"] = [
      ...tenonCommands.map(name => ({ source: "tenon" as const, name })), ...this.plugins()];
    if (!runtime) return { type: "CommandList", commands };
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const target = runtimeId ? remote : session?.remote;
      const found = target ? this.remote(target, runtime, cwd, deadline)
        : this.discover(runtime, cwd ?? dirname(this.runs.config));
      commands.push(...await untilAbort(found, deadline));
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
    return this.cached([runtimeId, cwd], signal => driver.listCommands!(cwd, signal));
  }

  private async remote(remote: RemoteTarget, runtimeId: string, cwd: string | undefined, signal: AbortSignal) {
    // 授权和开关每次都查，包括命中缓存时。
    const { peerId } = remote;
    const enabled = () => {
      if (!this.runs.store.remoteExecution(peerId, runtimeId)) fail("RemoteExecutionDisabled", "Remote execution disabled");
    };
    enabled();
    const { runtime } = await this.runs.target(remote, runtimeId, signal);
    const client = this.runs.remotes!.peers.online(peerId);
    const driver = this.runs.registry.hostDriver(runtime.harness);
    const result = await this.cached([runtimeId, cwd, peerId], async deadline => {
      const query: QueryCommands = async skills => {
        enabled();
        const { commands } = await client.request({ type: "ListRemoteCommands", runtimeId, skills }, undefined, deadline);
        return commands.filter((item): item is NativeCommand =>
          (item.source === "runtime" || item.source === "skill") && !!item.text);
      };
      return driver?.listRemoteCommands ? driver.listRemoteCommands(cwd, deadline, query) : query([]);
    });
    enabled();
    return result;
  }

  private cached(ids: (string | undefined)[], list: (signal: AbortSignal) => Promise<NativeCommand[]>) {
    const key = JSON.stringify(ids);
    const cached = this.native.get(key);
    if (cached && Date.now() - cached.at < lifetime) return cached.commands;
    const commands = list(AbortSignal.any([this.shutdown, AbortSignal.timeout(lifetime)])).then(tidy);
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
