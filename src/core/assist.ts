import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AssistModel, Runtime, Session } from "@tenonade/protocol";
import type { Logger } from "pino";
import { paths, privateDirectory } from "../paths.js";
import type { AssistResult, RuntimeDriver, RuntimeSession } from "../runtime/driver.js";
import { turnError } from "../runtime/failure.js";
import { untilAbort } from "../runtime/stdio.js";
import type { Runs } from "./runs.js";

// 正文中的标签和换行只作为 JSON 字符串的内容，不能改变消息边界。
export function quote(value: unknown) {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function smallModel(driver: RuntimeDriver, runtime: Runtime, session: Session, native?: RuntimeSession) {
  const current = session.config.modelId ?? native?.modelId;
  return (native?.models ?? runtime.models).find(({ id }) => {
    if (driver.canUseAssistModel && !driver.canUseAssistModel(id, current)) return false;
    return /(?:^|[-.])(luna|mini|nano|haiku|flash|lite)(?:[-.]|$)/i.test(id.slice(id.lastIndexOf("/") + 1));
  })?.id;
}

interface Prompt {
  kind: "title" | "suggestion" | "ledger";
  instructions: string;
  data: string;
  clean(text: string): string | undefined;
}

/** 在临时目录单独调用一次，不向驱动传入主会话或工作区。 */
export async function generate(runs: Runs, session: Session, setting: AssistModel, prompt: Prompt, signal: AbortSignal, logger: Logger) {
  if (setting.mode === "off" || setting.mode === "auto" && session.remote) return;
  const { driver, runtime } = runs.registry.get(setting.mode === "model" ? setting.runtimeId! : session.runtimeId);
  if (!driver.generateAssist) return;
  // 重启后回看已结束的会话时可能还在探测目录，不要把临时的空目录缓存为这一轮没有建议。
  if (setting.mode === "auto" && runtime.discoveryStatus === "discovering") {
    await untilAbort(runs.registry.discover(runtime.id), signal);
  }
  const model = setting.mode === "model" ? setting.model : smallModel(driver, runtime, session, runs.live.get(session.id)?.native);
  if (!model) return;
  // 原生错误可能回显消息或凭据。建议失败只记录分类，正常取消不记日志。
  function failed(kind: string): undefined {
    if (signal.aborted && signal.reason?.name !== "TimeoutError") return;
    if (signal.aborted) kind = "timeout";
    if (prompt.kind === "title") logger.info({ harness: driver.harness, model, kind }, "Title generation failed");
    else logger.info({ kind }, prompt.kind === "ledger" ? "Ledger check failed" : "Input suggestion generation failed");
  }
  let cwd: string | undefined;
  let result: Promise<AssistResult> | undefined;
  try {
    const { assist } = paths(dirname(runs.config));
    privateDirectory(assist);
    cwd = await mkdtemp(join(assist, "tenon-" + prompt.kind + "-"));
    signal.throwIfAborted();
    if (prompt.kind === "title" && runs.store.session(session.id).titleSource !== "prompt") return;
    result = driver.generateAssist({ model, instructions: prompt.instructions, data: prompt.data, cwd, signal });
    const reply = await untilAbort(result, signal);
    if (reply && typeof reply !== "string") return failed(reply.kind);
    const value = reply && prompt.clean(reply);
    if (!value) return failed("empty_result");
    return value;
  } catch (error) {
    // 取消后驱动还要回收子进程，不能先删工作目录或退出 daemon。
    if (signal.aborted && result) await untilAbort(result, AbortSignal.timeout(2500)).catch(() => {});
    failed(turnError(error instanceof Error ? error.message : String(error), error).kind);
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  }
}
