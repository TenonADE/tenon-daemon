import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  InstallPlugin, InvokePluginAction, PluginActionField, PluginActionResult, PluginInfo, PluginUpdated,
  PluginView, PluginViewChanged, SetPluginEnabled, Session, SessionPlugin,
} from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import type { ViewGetResult } from "@tenonade/protocol/plugin-rpc";
import type { Logger } from "pino";
import { fail } from "../core/errors.js";
import { privateDirectory, writePrivateJson } from "../paths.js";
import { install, pluginEntry } from "./install.js";
import { checkTools } from "./tools.js";
import { PluginRpc, type HostHandler } from "./rpc.js";

interface Plugin {
  info: PluginInfo;
  rpc?: PluginRpc;
  stopping?: Promise<void>;
  restarts: number[];
}

type Selector = (source: PluginActionField["source"], id: string) => boolean;

export class PluginHost extends EventEmitter<{ ready: [string]; plugin: [PluginUpdated]; view: [PluginViewChanged] }> {
  private readonly plugins = new Map<string, Plugin>();
  private readonly directory;
  private readonly data;
  private readonly file;
  private closing = false;

  constructor(home: string, private readonly logger: Logger, private readonly selectable: Selector,
    private readonly handler: (pluginId: string) => HostHandler, private readonly builtins?: string) {
    super();
    this.directory = join(home, "plugins");
    this.data = join(home, "plugin-data");
    this.file = join(home, "data", "plugins.json");
    const saved: PluginInfo[] = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : [];
    for (const info of saved) {
      if (info.builtin) continue;
      const { id } = decodePluginManifest(info.manifest);
      delete info.autoBind;
      this.plugins.set(id, { info, restarts: [] });
    }
    // 只信任发行目录内的清单。已有的独立安装继续使用原版本和显式绑定。
    if (builtins) for (const id of ["memory", "remote-hand", "super-agent"]) {
      const path = join(builtins, id, "tenon-plugin.json");
      if (this.plugins.has(id) || !existsSync(path)) continue;
      const manifest = decodePluginManifest(JSON.parse(readFileSync(path, "utf8")));
      if (manifest.id !== id) fail("InvalidPlugin", "Invalid builtin plugin ID");
      checkTools([manifest]);
      const previous = saved.find(info => info.builtin && info.manifest.id === id);
      const enabled = previous?.enabled ?? false;
      const { session, coordinator, workspaceProvider } = manifest.contributes;
      const info: PluginInfo = { type: "PluginInfo", manifest, enabled, builtin: true, peer: previous?.peer ?? false,
        status: enabled ? "starting" : "disabled",
        // 协调角色和工作区提供者各有绑定方式，其余会话工具才能对所有会话生效。
        ...(session && !coordinator && !workspaceProvider && { autoBind: enabled && !!previous?.autoBind }) };
      this.plugins.set(id, { info, restarts: [] });
    }
  }

  start() {
    for (const plugin of this.plugins.values()) {
      if (plugin.info.enabled && plugin.info.status !== "failed") void this.launch(plugin);
    }
  }

  list() {
    return Array.from(this.plugins.values(), plugin => plugin.info);
  }

  validate(bindings: SessionPlugin[], projectId: string | undefined, root: boolean) {
    let coordinator = false;
    const manifests = bindings.map(({ pluginId, projectIds }) => {
      const { info } = this.get(pluginId);
      if (info.manifest.contributes.coordinator) {
        if (!root || coordinator) fail("InvalidPlugin", "Choose one coordinator for an independent session");
        coordinator = true;
      } else if (projectIds) fail("InvalidPlugin", "Only coordinators can manage projects");
      if (projectIds && (!projectId || !projectIds.includes(projectId) ||
          projectIds.some(id => !this.selectable("project", id)))) {
        fail("InvalidPlugin", "Select registered projects including the session project");
      }
      return info.manifest;
    });
    if (manifests.some(manifest => manifest.contributes.workspaceProvider)) {
      fail("InvalidPlugin", "Workspace providers can only be selected through remote.workspaceProvider");
    }
    if (new Set(manifests).size !== bindings.length) fail("InvalidPlugin", "Duplicate plugin binding");
    checkTools(manifests);
  }

  coordinates(bindings: SessionPlugin[] = []) {
    return bindings.some(({ pluginId }) => this.plugins.get(pluginId)?.info.manifest.contributes.coordinator);
  }

  // 会话成为 Super Agent 时只为它打开内置记忆，不改变对所有会话生效的开关。
  async withMemory(bindings: SessionPlugin[]) {
    const pluginId = "memory";
    const memory = this.plugins.get(pluginId)?.info;
    if (!memory?.builtin || !this.coordinates(bindings)) return bindings;
    if (!memory.enabled) await this.setEnabled({ type: "SetPluginEnabled", pluginId, enabled: true });
    return bindings.some(b => b.pluginId === pluginId) ? bindings : [...bindings, { pluginId }];
  }

  enabled(session: Session) {
    const ids = new Set(session.plugins?.map(p => p.pluginId));
    if (session.remote) ids.add(session.remote.workspaceProvider);
    for (const { info } of this.plugins.values()) if (info.autoBind) ids.add(info.manifest.id);
    return [...ids].flatMap(pluginId => {
      const plugin = this.plugins.get(pluginId);
      return plugin?.info.enabled && !plugin.stopping ? [plugin.info] : [];
    });
  }

  private get(id: string) {
    const plugin = this.plugins.get(id);
    if (!plugin) fail("NotFound", "Unknown plugin");
    if (this.closing || plugin.stopping) fail("PluginBusy", "Plugin is stopping");
    return plugin;
  }

  private publish(pluginId: string, plugin?: PluginInfo) {
    this.emit("plugin", { type: "PluginUpdated", pluginId, plugin });
  }

  install(command: InstallPlugin, signal: AbortSignal) {
    return install(this.directory, command, signal, (staged, { manifest }) => {
      if (this.closing) fail("Cancelled", "Daemon is stopping");
      const { id } = manifest;
      const target = join(this.directory, id);
      if (this.plugins.has(id) || lstatSync(target, { throwIfNoEntry: false })) {
        fail("AlreadyExists", "Plugin already installed");
      }
      const info: PluginInfo = { type: "PluginInfo", manifest, enabled: false, peer: false, status: "disabled" };
      renameSync(staged, target);
      try {
        writePrivateJson(this.file, [...this.list(), info]);
      } catch (error) {
        renameSync(target, staged);
        throw error;
      }
      this.plugins.set(id, { info, restarts: [] });
      this.publish(id, info);
      return info;
    });
  }

  async setEnabled({ pluginId, enabled, peer, autoBind }: SetPluginEnabled) {
    const plugin = this.get(pluginId);
    const { info: old } = plugin;
    const channel = !!old.manifest.contributes.peer;
    if (peer && !channel) fail("Forbidden", "Plugin does not declare peer");
    if (autoBind && old.autoBind === undefined) fail("Forbidden", "Plugin cannot apply to all sessions");
    const start = enabled && !plugin.rpc;
    const opening = !!old.builtin && enabled && !old.enabled && channel;
    const info = { ...old, enabled, peer: peer ?? (opening || old.peer),
      ...(old.autoBind !== undefined && { autoBind: enabled && (autoBind ?? old.autoBind) }) };
    if (!enabled || start) {
      info.status = enabled ? "starting" : "disabled";
      delete info.error;
      plugin.restarts = [];
    }
    writePrivateJson(this.file, this.list().map(item => item === old ? info : item));
    plugin.info = info;
    if (!enabled) await this.stop(plugin);
    if (start) await this.launch(plugin);
    else this.publish(pluginId, info);
    return plugin.info;
  }

  async remove(pluginId: string) {
    const plugin = this.get(pluginId);
    if (plugin.info.builtin) fail("Forbidden", "Disable the builtin plugin instead");
    await this.stop(plugin);
    rmSync(join(this.directory, pluginId), { recursive: true, force: true });
    writePrivateJson(this.file, this.list().filter(info => info !== plugin.info));
    this.plugins.delete(pluginId);
    this.publish(pluginId);
  }

  private async launch(plugin: Plugin) {
    const { manifest } = plugin.info;
    const { id } = manifest;
    plugin.info = { ...plugin.info, status: "starting" };
    this.publish(id, plugin.info);
    const dataDir = join(this.data, id);
    let rpc: PluginRpc;
    try {
      const entry = pluginEntry(join(plugin.info.builtin ? this.builtins! : this.directory, id), manifest.entry);
      privateDirectory(this.data);
      privateDirectory(dataDir);
      rpc = new PluginRpc(entry, dataDir, this.logger.child({ pluginId: id }), () => {
        if (manifest.contributes.view && plugin.rpc === rpc) this.emit("view", { type: "PluginViewChanged", pluginId: id });
      }, this.handler(id));
    } catch (error) {
      this.failed(plugin, error as Error);
      return;
    }
    plugin.rpc = rpc;
    void rpc.closed.then(error => {
      if (plugin.rpc !== rpc) return;
      plugin.rpc = undefined;
      const { restart } = manifest;
      if (restart) {
        const now = Date.now();
        plugin.restarts = plugin.restarts.filter(time => time > now - restart.windowSec * 1000);
        if (plugin.restarts.length < restart.max) {
          plugin.restarts.push(now);
          return this.launch(plugin);
        }
      }
      this.failed(plugin, error);
    });
    try {
      await rpc.request({ method: "initialize", params: { api: 1, dataDir } });
      if (plugin.rpc !== rpc) return;
      plugin.info = { ...plugin.info, status: "running" };
      this.publish(id, plugin.info);
      this.emit("ready", id);
    } catch (error) {
      if (plugin.rpc !== rpc) return;
      rpc.stop(error as Error);
      await rpc.closed;
    }
  }

  private failed(plugin: Plugin, error: Error) {
    const { id } = plugin.info.manifest;
    plugin.info = { ...plugin.info, status: "failed", error: error.message || "Plugin failed" };
    this.publish(id, plugin.info);
    try {
      writePrivateJson(this.file, this.list());
    } catch (err) {
      this.logger.error({ err, pluginId: id }, "Could not save plugin failure");
    }
  }

  private stop(plugin: Plugin) {
    if (plugin.stopping) return plugin.stopping;
    const rpc = plugin.rpc;
    plugin.rpc = undefined;
    plugin.stopping = (rpc?.shutdown() ?? Promise.resolve()).finally(() => { plugin.stopping = undefined; });
    return plugin.stopping;
  }

  close() {
    this.closing = true;
    return Promise.all(Array.from(this.plugins.values(), plugin => this.stop(plugin)));
  }

  running(pluginId: string) {
    const { rpc, info } = this.get(pluginId);
    if (!rpc || info.status !== "running") fail("PluginUnavailable", "Plugin is not running");
    return { rpc, manifest: info.manifest, peer: info.peer, dataDir: join(this.data, pluginId) };
  }

  async view(pluginId: string, signal: AbortSignal): Promise<PluginView> {
    const { rpc, manifest } = this.running(pluginId);
    if (!manifest.contributes.view) fail("NotFound", "No plugin view");
    const { items } = await rpc.request({ method: "view.get", params: {} }, signal) as ViewGetResult;
    return { type: "PluginView", pluginId, items };
  }

  async invoke({ pluginId, actionId, values }: InvokePluginAction, signal: AbortSignal) {
    const { rpc, manifest } = this.running(pluginId);
    const { actions } = manifest.contributes;
    const action = actions?.find(item => item.id === actionId);
    if (!action) fail("NotFound", "Unknown plugin action");
    if (Object.keys(values).length !== action.fields.length) fail("InvalidArguments", "Unexpected action fields");
    for (const field of action.fields) {
      const value = values[field.id];
      if (!Object.hasOwn(values, field.id) || !this.validField(field, value)) {
        fail("InvalidArguments", "Invalid action field: " + field.id);
      }
    }
    return await rpc.request({ method: "action.invoke", params: { actionId, values } }, signal) as PluginActionResult;
  }

  private validField(field: PluginActionField, value: unknown) {
    switch (field.type) {
      case "boolean": return typeof value === "boolean";
      case "text": return typeof value === "string";
      case "enum": return typeof value === "string" && field.options?.includes(value);
      case "selector": return typeof value === "string" && this.selectable(field.source, value);
    }
  }
}
