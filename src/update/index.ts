import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonInfo, StartUpdate, UpdateRecord, UpdateStatus } from "@tenonade/protocol";
import type { Logger } from "pino";
import { fail } from "../core/errors.js";
import { appInfo, bundledVersion, remove, stagePath } from "./app.js";
import { alive, launch } from "./job.js";
import { installedApp } from "./source.js";
import { active, type Entry, finish, lockPath, newerThan, readEntries, saveEntry, useRuntime } from "./state.js";

/** 受理更新请求和查询记录。执行更新的是独立任务，见 worker.ts。 */
export class Updates {
  private work: Promise<unknown> = Promise.resolve();
  private readonly lock: string;

  constructor(private readonly home: string, readonly daemon: DaemonInfo, private readonly busy: () => boolean, private readonly logger: Logger) {
    this.lock = lockPath(home);
  }

  /** 查询和受理逐个进行，判断与保存之间不会插进另一次更新。 */
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.work.then(action);
    this.work = result.catch(() => {});
    return result;
  }

  status(updateId?: string) {
    return this.serial(async () => {
      const entries = await this.recover();
      return this.report((updateId === undefined ? entries.at(-1) : entries.find(({ record }) => record.updateId === updateId))?.record);
    });
  }

  start(command: StartUpdate) {
    return this.serial(async () => {
      const { updateId, component, targetVersion } = command;
      const interruptTasks = command.interruptTasks ?? false;
      const entries = await this.recover();
      const known = entries.find(({ record }) => record.updateId === updateId);
      if (known) {
        const { record } = known;
        if (record.component !== component || record.targetVersion !== targetVersion || known.interruptTasks !== interruptTasks) {
          fail("RequestConflict", "Update ID was already used for a different update");
        }
        return this.report(record);
      }
      const last = entries.at(-1);
      if (active(last)) return this.report(last!.record);
      const status = await this.report();
      const current = status[component];
      if (!current) fail("UpdateUnavailable", "Tenon App is not installed");
      if (current.blockedReason) fail("UpdateUnavailable", `Cannot update: ${current.blockedReason}`);

      const entry: Entry = { record: { updateId, component, targetVersion, updatedAt: Date.now() }, interruptTasks };
      const settle = (result: NonNullable<UpdateRecord["result"]>, message?: string) => {
        finish(this.home, entry, result, message);
        this.logger.info({ version: targetVersion, status: result }, `Update ${component}`);
        return { ...status, update: entry.record };
      };
      if (!newerThan(targetVersion, current.version)) return settle("upToDate");
      // App 没开着时只换文件，不影响任务。
      if (!interruptTasks && (component === "daemon" || status.app!.running) && this.busy()) return settle("busy");

      const job = randomBytes(3).toString("hex");
      try {
        mkdirSync(this.lock);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        fail("UpdateUnavailable", "Another update is running");
      }
      // SSH 更新脚本的锁是空目录，靠这个文件区分。
      writeFileSync(join(this.lock, "job"), job);
      entry.job = job;
      entry.record.phase = "downloading";
      saveEntry(this.home, entry);
      try {
        await launch(job, this.lock, this.home);
      } catch (err) {
        this.logger.error({ err }, "Could not start the update job");
        rmSync(this.lock, { recursive: true });
        return settle("failed", "Could not start the update job");
      }
      this.logger.info({ version: targetVersion, phase: "downloading" }, `Update ${component}`);
      return { ...status, update: entry.record };
    });
  }

  private async report(update?: UpdateRecord): Promise<UpdateStatus> {
    const app = await appInfo();
    // 从源码运行的 daemon 不管理安装版。锁不属于自己的记录时，是 SSH 更新正在进行。
    const blockedReason = !this.daemon.install ? "sourceRun" : existsSync(this.lock) && !this.lockJob() ? "updating" : undefined;
    const blocked = blockedReason && { blockedReason };
    return { type: "UpdateStatus", daemon: { ...this.daemon, ...blocked }, ...(app && { app: { ...app, ...blocked } }), ...(update && { update }) };
  }

  private lockJob() {
    try {
      return readFileSync(join(this.lock, "job"), "utf8");
    } catch {
      return undefined;
    }
  }

  /** 更新任务中途消失（如断电）时，按现在的版本补上结果，清理它留下的文件。 */
  private async recover(): Promise<Entry[]> {
    const entries = readEntries(this.home);
    const last = entries.at(-1);
    const job = active(last) ? last!.job! : this.lockJob();
    if (!job || await alive(job)) return entries;
    if (active(last)) {
      const { component, targetVersion, phase } = last!.record;
      let version: string | undefined = this.daemon.version;
      if (component === "app") {
        const previous = join(stagePath(job), "previous");
        if (!existsSync(installedApp) && existsSync(previous)) renameSync(previous, installedApp);
        await remove(stagePath(job));
        version = existsSync(installedApp) ? bundledVersion(installedApp) : undefined;
      }
      if (version && !newerThan(targetVersion, version)) {
        if (component === "daemon") useRuntime(this.home, version);
        finish(this.home, last!, "succeeded");
      } else finish(this.home, last!, !version ? "failed" : phase === "downloading" ? "downloadFailed" : "rolledBack", "Update was interrupted");
      this.logger.info({ version: targetVersion, status: last!.record.result }, `Update ${component}`);
    }
    if (this.lockJob()) await remove(this.lock);
    return entries;
  }
}
