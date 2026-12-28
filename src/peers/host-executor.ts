import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { hash } from "node:crypto";
import { glob, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, matchesGlob, relative, resolve } from "node:path";
import type { HostGlob, HostGrep, HostProject, RemoteHostCall, RemoteHostData, RemoteHostInput } from "@tenonade/protocol";
import type { Client } from "../api/client.js";
import { killTree, processes } from "../runtime/cancel.js";
import type { HostProgram } from "../runtime/driver.js";
import { inside } from "../runtime/remote-tools.js";
import { executable } from "../runtime/stdio.js";
import { git } from "../workspaces/git.js";
import { byteLimit, chunkSize, tooLarge } from "./remote-host.js";

type Reply = (data: RemoteHostData) => void;

async function read(path: string, signal: AbortSignal, encoding: BufferEncoding = "utf8") {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Expected a regular file");
  if (info.size > byteLimit) throw new Error(tooLarge);
  return readFile(path, { encoding, signal });
}

export async function projectFiles(cwd: string, input: Omit<HostProject, "type">, signal: AbortSignal) {
  const result: Record<string, string> = Object.create(null);
  let bytes = 0;
  const files = new Map<string, boolean>(), root = await realpath(cwd);
  // glob 不进入符号链接，而技能目录常是链接，所以逐个列出。
  const skills = await Promise.all(input.skillDirs.map(dir => readdir(resolve(cwd, dir))
    .then(names => names.map(name => join(dir, name, "SKILL.md")), () => [])));
  for (const [patterns, limited] of [[input.rules, false], [skills.flat(), false], [input.inside ?? [], true]] as const) {
    for (const pattern of patterns) {
      for await (const file of pattern.includes("*") ? glob(pattern, { cwd }) : [pattern]) {
        if (!files.has(file)) files.set(file, limited);
        if (files.size > 512) throw new Error("Project exceeds 512 files");
      }
    }
  }
  for (const [path, limited] of files) {
    // 规则里的引用可能指向目录或读不了的文件，与缺失一样省略。
    const file = await realpath(resolve(cwd, path)).catch(() => undefined);
    if (!file || limited && !inside(root, file)) continue;
    const text = await read(file, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (text === undefined) continue;
    bytes += Buffer.byteLength(text);
    if (bytes > byteLimit) throw new Error(tooLarge);
    result[path] = text;
  }
  return result;
}

// 要新建的文件按最近存在的上级目录判断。悬空链接无法确定目标，不猜。
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || await lstat(path).catch(() => undefined)) throw error;
    return join(await real(dirname(path)), basename(path));
  }
}

const writing = new Map<string, Promise<void>>();

/** 同一文件的核对和写入依次进行，不同会话也一样。path 已解析符号链接。 */
async function replace(path: string, text: string, expected: string | undefined, signal: AbortSignal) {
  const previous = writing.get(path);
  const current = (async () => {
    await previous?.catch(() => {});
    const changed = new Error("File has changed since it was read. Read it again before writing to it.");
    const before = await readFile(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if ((before && hash("sha256", before)) !== expected) throw changed;
    signal.throwIfAborted();
    // 打开文件会截断原内容。开始写入后即使断线也要写完。
    await writeFile(path, text, { flag: before ? "w" : "wx" }).catch(error => { throw error.code === "EEXIST" ? changed : error; });
  })();
  writing.set(path, current);
  try { await current; } finally { if (writing.get(path) === current) writing.delete(path); }
}

/** A 端的授权只存在于打开 Run 的这条连接上，cwd 由 A 在打开时固定。 */
export class HostExecutor {
  ready = false;
  private readonly lifetime = new AbortController();
  private readonly writes = new Map<string, { path: string; text: string }>();
  private readonly calls = new Map<string, AbortController>();

  private process?: { id: string; child: ChildProcessWithoutNullStreams };
  private kept = new Set<number>();

  constructor(private readonly client: Client, private readonly runId: string, private readonly cwd: string,
    private readonly program?: HostProgram, private readonly attachments?: string) {
    client.on("hostCall", this.receive);
    client.once("close", this.close);
  }

  /** 每轮开始前调用。前几轮留下的后台命令不随本轮取消。 */
  keep(background: boolean) {
    this.kept = new Set(background && this.process ? processes().get(this.process.child.pid!) : []);
  }

  interrupt() {
    // 人工审批启动的命令有时没有原生进程 ID，取消后清理执行器仍在运行的后代。
    if (this.process) killTree(this.process.child, this.kept);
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
    if (input.type === "stdin") {
      if (this.process?.id !== callId) return reply({ type: "error", message: "Unknown remote process" });
      this.process.child.stdin.write(Buffer.from(input.text, "base64"));
      return;
    }
    if (this.program && input.type !== "process" && !(input.type === "read" && this.attachments && input.encoding === "base64")) {
      return reply({ type: "error", message: "Driver only permits its declared process and attachments" });
    }
    if (!this.ready && input.type !== "project" && input.type !== "process") {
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
    const job = input.type === "process" ? this.start(callId, signal, reply) : this.execute(input, signal, reply);
    void job.catch(error => {
      reply({ type: "error", message: String(error.message).slice(0, 4096) });
    }).finally(() => this.calls.delete(callId));
  };

  private async start(id: string, signal: AbortSignal, reply: Reply) {
    if (!this.program || this.process || this.calls.size !== 1) throw new Error("Remote program not available on the project computer");
    const { file, args, env, info } = await this.program(this.cwd, signal);
    signal.throwIfAborted();
    if (Buffer.byteLength(info) > byteLimit) throw new Error(tooLarge);
    const child = spawn(file, args, { cwd: this.cwd, env, detached: true });
    this.process = { id, child };
    const stop = () => killTree(child);
    signal.addEventListener("abort", stop, { once: true });
    child.stderr.resume();
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", () => {
          for (let i = 0; i < info.length; i += chunkSize) reply({ type: "chunk", text: info.slice(i, i + chunkSize) });
          reply({ type: "ready" });
          child.stdout.on("data", (data: Buffer) => {
            const text = data.toString("base64");
            for (let i = 0; i < text.length; i += chunkSize) reply({ type: "chunk", text: text.slice(i, i + chunkSize) });
          });
        });
        child.once("exit", code => {
          reply({ type: "exit", code: code ?? undefined, cancelled: signal.aborted, timedOut: false });
          resolve();
        });
      });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async execute(input: Exclude<RemoteHostInput, { type: "cancel" | "process" | "stdin" }>, signal: AbortSignal, reply: Reply) {
    const { cwd } = this;
    let bytes = 0;
    const send = (text: string, stream?: "stdout" | "stderr", path?: string) => {
      for (let i = 0; i < text.length || !i; i += chunkSize) {
        reply({ type: "chunk", text: text.slice(i, i + chunkSize), stream, path });
      }
    };
    const output: typeof send = (text, ...rest) => {
      bytes += Buffer.byteLength(text);
      if (bytes > byteLimit) throw new Error(tooLarge);
      send(text, ...rest);
    };
    switch (input.type) {
      // 文件大小已在读取前检查，不按 base64 之后的长度再算一次。
      case "read": {
        const path = this.program ? await realpath(resolve(cwd, input.path)) : resolve(cwd, input.path);
        if (this.program && !inside(await realpath(this.attachments!), path)) throw new Error("Invalid attachment");
        send(await read(path, signal, input.encoding));
        break;
      }
      case "resolve": send(await real(resolve(cwd, input.path))); break;
      case "write": {
        const file = await real(resolve(cwd, input.path));
        await mkdir(dirname(file), { recursive: true });
        await replace(file, input.text, input.expected, signal);
        break;
      }
      case "project": {
        const files = await projectFiles(cwd, input, signal);
        for (const [path, text] of Object.entries(files)) send(text, undefined, path);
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
            ...(input.glob ? ["-g", input.glob] : []), ...(input.fileType ? ["-t", input.fileType] : []),
            ...(input.output === "files" ? ["-l"] : input.output === "count" ? ["-c"] : []),
            ...(input.before ? ["-B", String(input.before)] : []), ...(input.after ? ["-A", String(input.after)] : []),
            ...(input.onlyMatching ? ["-o"] : []), ...(input.multiline ? ["-U", "--multiline-dotall"] : []), "-e", input.pattern];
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
  if (input.type === "grep" && (input.fileType || input.before || input.after || input.onlyMatching || input.multiline)) {
    throw new Error("This search option needs ripgrep (rg) on the project computer");
  }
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
    if (filter && !matchesGlob(path.startsWith("..") ? file : path, filter.includes("/") ? filter : "**/" + filter)) continue;
    if (!pattern) {
      const info = await stat(file).catch(() => undefined);
      if (info?.isFile() && info.size <= byteLimit) add(path);
    } else {
      const text = await read(file, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (text === undefined || text.includes("\0")) continue;
      const { output } = input as HostGrep;
      const lines = text.split("\n").flatMap((line, i) => pattern.test(line) ? [path + ":" + (i + 1) + ":" + line] : []);
      if (!output) lines.forEach(add);
      else if (lines.length) add(output === "files" ? path : path + ":" + lines.length);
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
