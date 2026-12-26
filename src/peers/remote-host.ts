import { randomUUID } from "node:crypto";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { decodeMessage, type HostGrep, type RemoteHostCall, type RemoteHostData, type RemoteHostInput } from "@tenonade/protocol";
import type { RemoteHost, RemoteProcess } from "../runtime/driver.js";

// 即使每个 UTF-16 单元都编码成六字节的 JSON 转义，仍留有帧头空间。
export const chunkSize = 128 * 1024;
export const byteLimit = 8 * 1024 * 1024;
export const tooLarge = "Remote file or output exceeds 8 MiB";

type Pending = { stream: ReadableStreamDefaultController<RemoteHostData>; uncertain: boolean };

/** B 端。只经打开 Run 的连接发出请求，不重连、不重放。 */
export class HostProxy implements RemoteHost {
  private readonly pending = new Map<string, Pending>();
  private readonly commands = new Map<string, string>();
  private closed = false;

  constructor(private readonly runId: string, private readonly send: (call: RemoteHostCall) => void) {}

  close() {
    this.closed = true;
    for (const { stream, uncertain } of this.pending.values()) {
      stream.error(new Error(uncertain
        ? "Remote Run disconnected. The outcome is unknown. The operation may have already run. Check the result before retrying."
        : "Remote Run disconnected"));
    }
    this.pending.clear();
  }

  receive(id: string, data: RemoteHostData) {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (data.type === "error") entry.stream.error(new Error(data.message));
    else {
      entry.stream.enqueue(data);
      if (data.type === "chunk" || data.type === "ready") return;
      entry.stream.close();
    }
    this.pending.delete(id);
  }

  private push(callId: string, input: RemoteHostInput) {
    if (this.closed) throw new Error("Remote Run disconnected");
    const frame: RemoteHostCall = { type: "RemoteHostCall", runId: this.runId, callId, input };
    if (!decodeMessage(frame)) throw new Error("Invalid remote host call");
    this.send(frame);
  }

  private async *request(input: RemoteHostInput, callId = randomUUID()) {
    const uncertain = input.type === "exec" || input.type === "write";
    const result = new ReadableStream<RemoteHostData>({
      start: stream => { this.pending.set(callId, { stream, uncertain }); },
      cancel: () => {
        if (this.pending.delete(callId) && input.type === "exec") this.push(callId, { type: "cancel" });
      },
    });
    try {
      if (input.type === "write") {
        if (Buffer.byteLength(input.text) > byteLimit) throw new Error(tooLarge);
        for (let i = 0; !i || i < input.text.length; i += chunkSize) {
          this.push(callId, { ...input, offset: i, text: input.text.slice(i, i + chunkSize), last: i + chunkSize >= input.text.length });
        }
      } else this.push(callId, input);
      yield* result;
    } finally {
      this.pending.delete(callId);
    }
  }

  async openProcess(signal: AbortSignal): Promise<RemoteProcess> {
    const id = randomUUID();
    const close = () => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      pending.stream.error(new Error("Remote process closed"));
      this.push(id, { type: "cancel" });
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    const frames = this.request({ type: "process" }, id);
    async function* stdout() {
      for await (const frame of frames) {
        if (frame.type !== "chunk") throw new Error("Remote process exited");
        yield Buffer.from(frame.text, "base64");
      }
    }
    try {
      let info = "";
      for (;;) {
        const { value: frame } = await frames.next();
        if (frame?.type === "ready") break;
        if (frame?.type !== "chunk") throw new Error("Remote process failed to start");
        info += frame.text;
        if (info.length > byteLimit) throw new Error(tooLarge);
      }
      return { info, stdout: stdout(), close, write: data => {
        if (!this.pending.has(id)) throw new Error("Remote process disconnected");
        const text = data.toString("base64");
        for (let i = 0; i < text.length; i += chunkSize) this.push(id, { type: "stdin", text: text.slice(i, i + chunkSize) });
      } };
    } catch (error) {
      close();
      throw error;
    } finally {
      signal.removeEventListener("abort", close);
    }
  }

  private async text(input: RemoteHostInput) {
    let text = "";
    for await (const part of this.request(input)) if (part.type === "chunk") text += part.text;
    return text;
  }

  readFile(path: string) { return this.text({ type: "read", path }); }
  async readBinary(path: string) { return Buffer.from(await this.text({ type: "read", path, encoding: "base64" }), "base64"); }
  resolve(path: string) { return this.text({ type: "resolve", path }); }
  async writeFile(path: string, text: string, expected?: string) {
    await this.text({ type: "write", path, text, offset: 0, last: true, expected });
  }
  glob(pattern: string, path?: string) { return this.text({ type: "glob", pattern, path }); }
  grep(input: Omit<HostGrep, "type">) { return this.text({ ...input, type: "grep" }); }

  async project(rules: string[], skillDirs: string[], inside?: string[]) {
    const files: Record<string, string> = Object.create(null);
    for await (const part of this.request({ type: "project", rules, skillDirs, inside })) {
      if (part.type === "chunk" && part.path) files[part.path] = (files[part.path] ?? "") + part.text;
      if (part.type === "done" && part.cwd && part.platform) return { cwd: part.cwd, platform: part.platform, files };
    }
    throw new Error("Missing remote project");
  }

  async *exec(id: string, command: string, timeoutMs?: number) {
    if (this.commands.has(id)) throw new Error("Duplicate command ID");
    const callId = randomUUID();
    this.commands.set(id, callId);
    try {
      for await (const part of this.request({ type: "exec", command, timeoutMs }, callId)) {
        if (part.type === "chunk" || part.type === "exit") yield part;
      }
    } finally {
      this.commands.delete(id);
    }
  }

  cancel(id: string) {
    const callId = this.commands.get(id);
    if (callId && this.pending.has(callId)) this.push(callId, { type: "cancel" });
  }
}
