import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  GetPluginAsset, GetPluginView, InstallPlugin, InvokePluginAction, JsonValue, OpenPluginPanel, PluginActionField,
  PluginActionResult, PluginContext, PluginInfo, PluginUpdated, PluginView, SetPluginEnabled, Session, SessionPlugin,
} from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import type { KeepAlive, PanelClose, ViewChanged, ViewGetResult } from "@tenonade/protocol/plugin-rpc";
import type { Logger } from "pino";
import { fail } from "../core/errors.js";
import { privateDirectory, writePrivateJson } from "../paths.js";
import { workbench } from "./workbench.js";
import { install, pluginEntry } from "./install.js";
import { checkTools, estimatedTokens } from "./tools.js";
import { PluginRpc, type CoreCall, type HostHandler } from "./rpc.js";
import { checkContext, checkManifest, findView, readAsset } from "./views.js";

interface Plugin {
  info: PluginInfo;
  rpc?: PluginRpc;
  launching?: Promise<void>;
  stopping?: Promise<void>;
  restarts: number[];
  /** 打开的面板、订阅的视图和在途请求。按需启动的插件没有使用者时停下，任务也只在使用期间可读。 */
  uses: Set<{ sessionId?: string }>;
  panels: Map<string, PanelClient>;
  keepAlive?: KeepAlive["params"];
  idle?: NodeJS.Timeout;
}

/** 面板所在的客户端连接。push 在消息真正发出后完成，插件据此控制输出速度。 */
export interface PanelClient {
  push(payload: JsonValue): Promise<void>;
  end(reason?: string): void;
}

const create = (info: PluginInfo): Plugin => ({
  info: { ...info, estimatedTokens: estimatedTokens(info.manifest) }, restarts: [], uses: new Set(), panels: new Map(),
});

type Selector = (source: PluginActionField["source"], id: string) => boolean;

export class PluginHost extends EventEmitter<{
  ready: [string]; plugin: [PluginUpdated]; view: [string, ViewChanged["params"]];
}> {
  private readonly plugins = new Map<string, Plugin>();
  private readonly directory;
  private readonly data;
  private readonly file;
  private closing = false;
  /** 按需启动的插件最后一次使用后保留多久。 */
  idleMs = 30_000;

  constructor(home: string, private readonly logger: Logger, private readonly selectable: Selector,
    private readonly projectPlugins: (projectId: string) => string[],
    private readonly handler: (pluginId: string) => HostHandler<CoreCall>, private readonly builtins?: string) {
    super();
    this.directory = join(home, "plugins");
    this.data = join(home, "plugin-data");
    this.file = join(home, "data", "plugins.json");
    const saved: PluginInfo[] = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : [];
    for (const info of saved) {
      if (info.builtin || info.manifest.id === workbench.id) continue;
      try {
        decodePluginManifest(info.manifest);
      } catch (err) {
        // 清单不符合现行格式时只跳过这一个，数据目录保留，重新安装即可恢复。
        this.logger.warn({ err, pluginId: info.manifest.id }, "Skipped an incompatible plugin");
        continue;
      }
      delete info.autoBind;
      this.plugins.set(info.manifest.id, create(info));
    }
    // 只信任发行目录内的清单。已有的独立安装继续使用原版本和显式绑定。
    if (builtins && existsSync(builtins)) for (const id of readdirSync(builtins)) {
      const path = join(builtins, id, "tenon-plugin.json");
      if (id === workbench.id || this.plugins.has(id) || !existsSync(path)) continue;
      const manifest = decodePluginManifest(JSON.parse(readFileSync(path, "utf8")));
      if (manifest.id !== id) fail("InvalidPlugin", "Invalid builtin plugin ID");
      checkManifest(manifest);
      checkTools([manifest]);
      const previous = saved.find(info => info.builtin && info.manifest.id === id);
      const { session, coordinator } = manifest.contributes;
      // 内置协调插件始终启用；内置会话工具插件只继承旧版明确开启的全局开关；按需面板插件默认启用。
      const enabled = !!coordinator
        || (session && !coordinator
          ? !!(previous?.enabled && previous.autoBind)
          : (previous?.enabled ?? !!manifest.activation));
      const info: PluginInfo = { type: "PluginInfo", manifest, enabled, builtin: true,
        status: enabled ? "starting" : "disabled",
        // 协调角色另有绑定方式，其余会话工具才能对所有会话生效。
        ...(session && !coordinator && { autoBind: enabled }) };
      this.plugins.set(id, create(info));
    }
    const enabled = saved.some(info => info.builtin && info.manifest.id === workbench.id && info.enabled);
    this.plugins.set(workbench.id, create({ type: "PluginInfo", manifest: workbench, builtin: true,
      enabled, autoBind: enabled, status: enabled ? "running" : "disabled" }));
  }

  /** 插件用 keepAlive 报告还有后台工作。 */
  get busy() {
    return [...this.plugins.values()].some(({ keepAlive }) => keepAlive && keepAlive.busy !== false);
  }

  start() {
    for (const plugin of this.plugins.values()) {
      const { enabled, status, manifest } = plugin.info;
      if (!enabled || manifest === workbench) continue;
      if (manifest.activation) plugin.info = { ...plugin.info, status: "idle", error: undefined };
      else if (status !== "failed") void this.launch(plugin);
    }
  }

  workbenchEnabled() {
    return this.get(workbench.id).info.enabled;
  }

  requireWorkbench() {
    if (!this.workbenchEnabled()) fail("PluginUnavailable", "Workbench is disabled");
  }

  list() {
    return Array.from(this.plugins.values(), plugin => plugin.info);
  }

  /** home 是 Super Agent 自己的目录，没有负责的本机项目时用它占位。 */
  validate(bindings: SessionPlugin[], home?: string) {
    let coordinator = false;
    const manifests = bindings.map(({ pluginId, projectIds, remoteProjects }) => {
      const { info } = this.get(pluginId);
      if (info.manifest.contributes.coordinator) {
        if (coordinator) fail("InvalidPlugin", "Choose one coordinator");
        coordinator = true;
      } else if (projectIds || remoteProjects) fail("InvalidPlugin", "Only coordinators can manage projects");
      if (projectIds?.some(id => id !== home && !this.selectable("project", id))) fail("InvalidPlugin", "Select registered projects");
      return info.manifest;
    });
    if (new Set(manifests).size !== bindings.length) fail("InvalidPlugin", "Duplicate plugin binding");
    checkTools(manifests);
  }

  coordinates(bindings: SessionPlugin[] = []) {
    return bindings.some(({ pluginId }) => this.plugins.get(pluginId)?.info.manifest.contributes.coordinator);
  }

  /** 负责的本机项目不含自己的目录，一个都没有时才写它。 */
  withProjects(bindings: SessionPlugin[], home: string) {
    return bindings.map(binding => {
      if (!this.coordinates([binding])) return binding;
      const [first = home, ...rest] = binding.projectIds?.filter(id => id !== home) ?? [];
      return { ...binding, projectIds: [first, ...rest] } satisfies SessionPlugin;
    });
  }

  /** 会话自己绑定的，加上所在项目的。 */
  private bindings({ plugins = [], projectId }: Session) {
    return [...plugins.map(p => p.pluginId), ...this.projectPlugins(projectId)];
  }

  bound(session: Session, pluginId: string) {
    return this.bindings(session).includes(pluginId);
  }

  enabled(session: Session) {
    const ids = new Set(this.bindings(session));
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
      if (this.plugins.has(id)) fail("AlreadyExists", "Plugin already installed");
      // 没有登记的目录是因不兼容而跳过的旧安装。链接安装只删链接。
      rmSync(target, { recursive: true, force: true });
      const plugin = create({ type: "PluginInfo", manifest, enabled: false, status: "disabled" });
      const { info } = plugin;
      renameSync(staged, target);
      try {
        writePrivateJson(this.file, [...this.list(), info]);
      } catch (error) {
        renameSync(target, staged);
        throw error;
      }
      this.plugins.set(id, plugin);
      this.publish(id, info);
      return info;
    });
  }

  async setEnabled({ pluginId, enabled, autoBind }: SetPluginEnabled) {
    const plugin = this.get(pluginId);
    const { info: old } = plugin;
    if (!enabled && old.builtin && old.manifest.contributes.coordinator) fail("Forbidden", "Domo is always enabled");
    if (autoBind && old.autoBind === undefined) fail("Forbidden", "Plugin cannot apply to all sessions");
    const start = enabled && !plugin.rpc && old.manifest !== workbench;
    const info = { ...old, enabled,
      ...(old.autoBind !== undefined && { autoBind: enabled }) };
    if (enabled && info.manifest === workbench) info.status = "running";
    else if (!enabled || start) {
      info.status = !enabled ? "disabled" : info.manifest.activation ? "idle" : "starting";
      delete info.error;
      plugin.restarts = [];
    }
    writePrivateJson(this.file, this.list().map(item => item === old ? info : item));
    plugin.info = info;
    // 先通知再停止，其他客户端的开关和面板马上变化，不用等进程退出。
    if (start && !info.manifest.activation) await this.launch(plugin);
    else this.publish(pluginId, info);
    if (!enabled) await this.stop(plugin);
    return plugin.info;
  }

  async remove(pluginId: string) {
    const plugin = this.get(pluginId);
    if (plugin.info.builtin) fail("Forbidden", "Builtin plugins cannot be removed");
    await this.stop(plugin);
    rmSync(join(this.directory, pluginId), { recursive: true, force: true });
    writePrivateJson(this.file, this.list().filter(info => info !== plugin.info));
    this.plugins.delete(pluginId);
    this.publish(pluginId);
  }

  private launch(plugin: Plugin) {
    return plugin.launching = this.spawn(plugin);
  }

  private async spawn(plugin: Plugin) {
    const { manifest } = plugin.info;
    const { id } = manifest;
    this.logger.info({ pluginId: id }, "Plugin starting");
    plugin.info = { ...plugin.info, status: "starting", error: undefined };
    this.publish(id, plugin.info);
    const dataDir = join(this.data, id);
    let rpc: PluginRpc;
    const handler = this.handler(id);
    try {
      const entry = pluginEntry(this.path(plugin), manifest.entry);
      privateDirectory(this.data);
      privateDirectory(dataDir);
      rpc = new PluginRpc(entry, dataDir, this.logger.child({ pluginId: id }), event => {
        if (plugin.rpc !== rpc) return;
        if (event.method === "view.changed") this.emit("view", id, event.params);
        else {
          plugin.keepAlive = event.params.active ? event.params : undefined;
          this.settle(plugin);
        }
      }, async (call, signal) => {
        if (call.method !== "host.panelMessage" && call.method !== "host.closePanel") return handler(call, signal);
        const { streamId } = call.params;
        const panel = plugin.panels.get(streamId);
        if (!panel) fail("StreamNotFound", "Panel closed");
        if (call.method === "host.panelMessage") {
          // 客户端要等 panel.open 返回才给额度，此时等待会互相卡住。
          if (rpc.opening(streamId)) fail("PanelBusy", "Return from panel.open before sending panel messages");
          await panel.push(call.params.payload);
        } else {
          plugin.panels.delete(streamId);
          panel.end(call.params.reason);
        }
        return null;
      });
    } catch (error) {
      this.logger.error({ pluginId: id, err: error }, "Plugin start failed");
      this.failed(plugin, error as Error);
      return;
    }
    plugin.rpc = rpc;
    void rpc.closed.then(error => {
      if (plugin.rpc !== rpc) return;
      plugin.rpc = undefined;
      this.logger.error({ pluginId: id, err: error }, "Plugin crashed");
      this.endPanels(plugin, error.message);
      const { restart } = manifest;
      if (restart && !manifest.activation) {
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
      this.logger.info({ pluginId: id }, "Plugin started");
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
    if (rpc) this.logger.info({ pluginId: plugin.info.manifest.id }, "Plugin stopping");
    this.endPanels(plugin, "Plugin stopped");
    plugin.rpc = undefined;
    plugin.stopping = (rpc?.shutdown() ?? Promise.resolve()).finally(() => { plugin.stopping = undefined; });
    return plugin.stopping;
  }

  private endPanels(plugin: Plugin, reason: string) {
    for (const panel of plugin.panels.values()) panel.end(reason);
    plugin.keepAlive = undefined;
    clearTimeout(plugin.idle);
  }

  private path({ info }: Plugin) {
    return join(info.builtin ? this.builtins! : this.directory, info.manifest.id);
  }

  /** 登记一次使用，返回的函数结束它，可重复调用。 */
  hold(pluginId: string, sessionId?: string) {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) fail("NotFound", "Unknown plugin");
    const use = { sessionId };
    plugin.uses.add(use);
    clearTimeout(plugin.idle);
    return () => {
      if (plugin.uses.delete(use)) this.settle(plugin);
    };
  }

  /** 插件正在为这个任务显示界面。 */
  viewing(pluginId: string, sessionId: string) {
    return [...this.plugins.get(pluginId)?.uses ?? []].some(use => use.sessionId === sessionId);
  }

  private settle(plugin: Plugin) {
    clearTimeout(plugin.idle);
    if (!plugin.info.manifest.activation || !plugin.rpc || plugin.uses.size || plugin.keepAlive) return;
    plugin.idle = setTimeout(() => {
      void this.stop(plugin);
      plugin.info = { ...plugin.info, status: "idle" };
      this.publish(plugin.info.manifest.id, plugin.info);
    }, this.idleMs).unref();
  }

  private manifest(pluginId: string) {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) fail("NotFound", "Unknown plugin");
    return plugin.info.manifest;
  }

  /** 等插件可用。按需启动的插件在这里启动，上次崩溃后再打开就是重试。 */
  private async ready(pluginId: string, start = true) {
    const current = this.plugins.get(pluginId);
    if (current?.info.enabled) await current.stopping;
    const plugin = this.get(pluginId);
    if (start && plugin.info.enabled && plugin.info.manifest.activation && !plugin.rpc) void this.launch(plugin);
    await plugin.launching;
    return this.running(pluginId);
  }

  close() {
    this.closing = true;
    return Promise.all(Array.from(this.plugins.values(), plugin => this.stop(plugin)));
  }

  running(pluginId: string) {
    const { rpc, info } = this.get(pluginId);
    if (!rpc || info.status !== "running") fail("PluginUnavailable", info.error ?? "Plugin is not running");
    return { rpc, manifest: info.manifest };
  }

  async view({ pluginId, viewId, subscribe }: GetPluginView, context: PluginContext, signal: AbortSignal): Promise<PluginView> {
    checkContext(findView(this.manifest(pluginId), viewId, false), context);
    const release = this.hold(pluginId, context.sessionId);
    try {
      const { rpc } = await this.ready(pluginId, subscribe !== false);
      const { content } = await rpc.request({ method: "view.get", params: { viewId, context } }, signal) as ViewGetResult;
      return { type: "PluginView", pluginId, viewId, content };
    } finally {
      release();
    }
  }

  asset(command: GetPluginAsset) {
    const plugin = this.get(command.pluginId);
    if (!plugin.info.enabled) fail("PluginUnavailable", "Plugin is disabled");
    if (plugin.info.manifest === workbench) fail("NotFound", "Plugin has no assets");
    return readAsset(this.path(plugin), plugin.info.manifest, command);
  }

  async openPanel({ pluginId, viewId, state }: OpenPluginPanel, context: PluginContext, streamId: string, client: PanelClient,
    signal: AbortSignal) {
    checkContext(findView(this.manifest(pluginId), viewId, true), context);
    const release = this.hold(pluginId, context.sessionId);
    try {
      const { rpc } = await this.ready(pluginId);
      const { panels } = this.get(pluginId);
      const close = (reason: PanelClose["params"]["reason"]) => {
        if (panels.delete(streamId)) rpc.notify({ jsonrpc: "2.0", method: "panel.close", params: { streamId, reason } });
        release();
      };
      panels.set(streamId, client);
      try {
        await rpc.request({ method: "panel.open", params: { streamId, viewId, context, state } }, signal);
      } catch (error) {
        // 撤销时插件可能已经打开，补一次关闭。插件自己拒绝的不用再通知。
        if (signal.aborted) close("detached");
        panels.delete(streamId);
        throw error;
      }
      return {
        send: (payload: JsonValue) => rpc.notify({ jsonrpc: "2.0", method: "panel.message", params: { streamId, payload } }),
        close,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async invoke(command: InvokePluginAction, context: PluginContext, signal: AbortSignal) {
    const { pluginId, actionId, viewId, itemId, values } = command;
    const manifest = this.manifest(pluginId);
    const { actions } = manifest.contributes;
    const action = actions?.find(item => item.id === actionId);
    if (!action) fail("NotFound", "Unknown plugin action");
    if (viewId) findView(manifest, viewId, false);
    if (action.item && !(viewId && itemId)) fail("InvalidArguments", "This action requires a view item");
    if (Object.keys(values).length !== action.fields.length) fail("InvalidArguments", "Unexpected action fields");
    for (const field of action.fields) {
      const value = values[field.id];
      if (!Object.hasOwn(values, field.id) || !this.validField(field, value)) {
        fail("InvalidArguments", "Invalid action field: " + field.id);
      }
    }
    const release = this.hold(pluginId, context.sessionId);
    try {
      const { rpc } = await this.ready(pluginId);
      return await rpc.request({ method: "action.invoke", params: { actionId, viewId, itemId, context, values } }, signal) as PluginActionResult;
    } finally {
      release();
    }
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
