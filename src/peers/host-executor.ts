import { spawn } from "node:child_process";
import { glob, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import type { HostGlob, HostGrep, RemoteHostCall, RemoteHostData, RemoteHostInput } from "@tenonade/protocol";
import type { Client } from "../api/client.js";
import { executable } from "../runtime/stdio.js";
import { git } from "../workspaces/git.js";
import { byteLimit, chunkSize, tooLarge } from "./remote-host.js";

type Reply = (data: RemoteHostData) => void;

async function read(path: string, signal: AbortSignal) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Expected a regular file");
  if (info.size > byteLimit) throw new Error(tooLarge);
  return readFile(path, { encoding: "utf8", signal });
}

/** A 端的授权只存在于打开 Run 的这条连接上，cwd 由 A 在打开时固定。 */
export class HostExecutor {
  ready = false;
  private readonly lifetime = new AbortController();
  private readonly writes = new Map<string, { path: string; text: string }>();
  private readonly calls = new Map<string, AbortController>();

  constructor(private readonly client: Client, private readonly runId: string, private readonly cwd: string) {
    client.on("hostCall", this.receive);
    client.once("close", this.close);
  }

  close = () => {
    this.client.off("hostCall", this.receive);
    this.client.off("close", this.close);
    this.lifetime.abort();
    this.writes.clear();
  };

  private receive = ({ runId, callId, input }: RemoteHostCall) => {
    if (runId !== this.runId || this.lifetime.signal.aborted) return;
    if (input.type === "cancel") {
      this.calls.get(callId)?.abort();
      return;
    }
    const reply: Reply = data => {
      if (this.lifetime.signal.aborted) return;
      void this.client.request({ type: "RemoteHostReply", runId, callId, data }).catch(this.close);
    };
    if (!this.ready && input.type !== "project") {
      return reply({ type: "error", message: "Remote Run not ready" });
    }
    if (this.calls.has(callId) || this.calls.size + this.writes.size >= 32 && !this.writes.has(callId)) {
      return reply({ type: "error", message: "Duplicate call or too many remote calls (max 32)" });
    }
    if (input.type === "write") {
      const file = this.writes.get(callId) ?? { path: input.path, text: "" };
      this.writes.delete(callId);
      if (file.path !== input.path || file.text.length !== input.offset) {
        return reply({ type: "error", message: "Unexpected write chunk" });
      }
      file.text += input.text;
      if (Buffer.byteLength(file.text) > byteLimit) return reply({ type: "error", message: tooLarge });
      if (!input.last) {
        this.writes.set(callId, file);
        return;
      }
      input.text = file.text;
    }
    const controller = new AbortController();
    this.calls.set(callId, controller);
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
    void this.execute(input, signal, reply).catch(error => {
      reply({ type: "error", message: String(error.message).slice(0, 4096) });
    }).finally(() => this.calls.delete(callId));
  };

  private async execute(input: Exclude<RemoteHostInput, { type: "cancel" }>, signal: AbortSignal, reply: Reply) {
    const { cwd } = this;
    let bytes = 0;
    const output = (text: string, stream?: "stdout" | "stderr", path?: string) => {
      bytes += Buffer.byteLength(text);
      if (bytes > byteLimit) throw new Error(tooLarge);
      for (let i = 0; i < text.length || !i; i += chunkSize) {
        reply({ type: "chunk", text: text.slice(i, i + chunkSize), stream, path });
      }
    };
    switch (input.type) {
      case "read": output(await read(resolve(cwd, input.path), signal)); break;
      case "write": {
        const file = resolve(cwd, input.path);
        await mkdir(dirname(file), { recursive: true });
        signal.throwIfAborted();
        // 打开文件会截断原内容。开始写入后即使断线也要写完。
        await writeFile(file, input.text);
        break;
      }
      case "project": {
        const files = new Set(input.rules);
        for (const dir of input.skillDirs) {
          for await (const file of glob("*/SKILL.md", { cwd: resolve(cwd, dir) })) {
            files.add(join(dir, file));
            if (files.size > 512) throw new Error("Project exceeds 512 files");
          }
        }
        for (const path of files) {
          try { output(await read(resolve(cwd, path), signal), undefined, path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        return reply({ type: "done", cwd, platform: process.platform });
      }
      case "exec": {
        const exit = await run(cwd, "bash", ["-c", input.command], signal, output, input.timeoutMs);
        return reply({ type: "exit", ...exit });
      }
      case "glob": case "grep": {
        const rg = executable("rg");
        if (!rg) {
          output(await fallback(cwd, input, signal));
          break;
        }
        const args = input.type === "glob" ? ["--files", "-g", input.pattern] :
          ["-nH", "--no-heading", "--color=never", ...(input.ignoreCase ? ["-i"] : []),
            ...(input.glob ? ["-g", input.glob] : []), "-e", input.pattern];
        let error = "";
        const exit = await run(cwd, rg, [...args, "--", input.path ?? "."], signal, (text, stream) => {
          if (stream === "stderr") error = (error + text).slice(0, 4096);
          else output(text);
        });
        if (exit.code !== 0 && exit.code !== 1 && !(exit.code === 2 && bytes)) throw new Error(error || "Search failed");
      }
    }
    reply({ type: "done" });
  }
}

// 没有 rg 时由 Git 处理忽略规则，普通目录跳过隐藏目录和依赖。
async function fallback(cwd: string, input: HostGlob | HostGrep, signal: AbortSignal) {
  const root = resolve(cwd, input.path ?? ".");
  const pattern = input.type === "grep" && new RegExp(input.pattern, input.ignoreCase ? "i" : "");
  const filter = input.type === "grep" ? input.glob : input.pattern;
  const directory = (await stat(root)).isDirectory();
  const listed = directory ? await git(root, ["ls-files", "-co", "--exclude-standard", "-z"]) : undefined;
  const files = !directory ? [""] : listed?.split("\0").filter(Boolean) ??
    glob("**/*", { cwd: root, exclude: ["**/node_modules"] });
  let result = "", size = 0;
  const add = (line: string) => {
    size += Buffer.byteLength(line) + 1;
    if (size > byteLimit) throw new Error(tooLarge);
    result += line + "\n";
  };
  for await (const name of files) {
    signal.throwIfAborted();
    const file = resolve(root, name);
    const path = relative(cwd, file);
    if (filter && !matchesGlob(name || path, filter.includes("/") ? filter : "**/" + filter)) continue;
    if (!pattern) {
      const info = await stat(file).catch(() => undefined);
      if (info?.isFile() && info.size <= byteLimit) add(path);
    } else {
      const text = await read(file, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (text === undefined || text.includes("\0")) continue;
      let number = 0;
      for (const line of text.split("\n")) {
        number++;
        if (pattern.test(line)) add(path + ":" + number + ":" + line);
      }
    }
  }
  return result;
}

function run(cwd: string, file: string, args: string[], signal: AbortSignal,
  output: (text: string, stream: "stdout" | "stderr") => void, timeoutMs = 120_000) {
  return new Promise<{ code?: number; timedOut: boolean; cancelled: boolean }>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(file, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false, size = 0, failure: unknown;
    const stop = () => {
      // shell 可能已经退出，但同组的孙进程仍持有输出管道。
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* 进程组已经结束 */ }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8").on("data", (text: string) => {
        if (failure) return;
        try {
          size += Buffer.byteLength(text);
          if (size > byteLimit) throw new Error(tooLarge);
          output(text, stream);
        } catch (error) { failure = error; stop(); }
      });
    }
    child.on("error", error => { failure = error; });
    child.on("close", code => {
      // stdout/stderr 都已关闭，不留下脱离命令生命周期的同组后台进程。
      stop();
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (failure) reject(failure);
      else resolve({ code: code ?? undefined, timedOut, cancelled: signal.aborted });
    });
  });
}
