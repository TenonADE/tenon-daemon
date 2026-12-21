import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Command } from "@tenonade/protocol";
import type { Result } from "../../src/api/client.js";
import type { Control, Stats } from "./worker.js";

const { E1_A, E1_SSH_CONFIG, E1_DIR = "daemon", E1_NODE = "node" } = process.env;
assert(E1_A && !E1_A.startsWith("-"), "设置 E1_A 为 SSH 目标");
const options = E1_SSH_CONFIG ? ["-F", E1_SSH_CONFIG] : [];
const ssh = (...args: string[]) => execFileSync("ssh", [...options, ...args], { encoding: "utf8", timeout: 30000 }).trim();
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const script = "dist/e1/test/cross-machine/worker.js";
export const real = process.argv.includes("--real");
export const direct = process.env.E1_DIRECT;
if (direct) assert(isIPv4(direct) && direct !== "0.0.0.0", "E1_DIRECT 须为 B 的 IPv4 地址");

async function deadline<T>(operation: Promise<T>, ms: number) {
  const signal = AbortSignal.timeout(ms);
  return Promise.race([operation, once(signal, "abort").then(() => { throw Error("E1 timeout"); })]);
}

export class Machine {
  private process?: ChildProcess;
  private lines!: AsyncIterator<string>;
  private exit!: Promise<unknown>;
  port = 0;
  head = "";
  answer = "";

  constructor(readonly home: string, readonly remote: boolean) {}

  async start() {
    const args = [script, this.remote ? "A" : "B", this.home, String(this.port), real ? "real" : "fake"];
    if (direct) args.push(direct);
    const child = this.process = this.remote
      ? spawn("ssh", [...options, E1_A!, "cd " + quote(E1_DIR) + " && exec " + [E1_NODE, ...args].map(quote).join(" ")],
          { stdio: ["pipe", "pipe", "inherit"] })
      : spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
    this.exit = once(child, "close");
    this.lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const { port, head, answer } = await this.read();
    this.port = port;
    this.head = head;
    this.answer = answer;
    console.log(this.remote ? "A" : "B", this.home, port ? (direct || "127.0.0.1") + ":" + port : "仅出站");
  }

  private async read() {
    const line = await deadline(this.lines.next(), 90000);
    assert(!line.done, "worker disconnected");
    return JSON.parse(line.value);
  }

  async control<T>(msg: Control): Promise<T> {
    this.process!.stdin!.write(JSON.stringify(msg) + "\n");
    const { result, error } = await this.read();
    if (error) throw Object.assign(new Error(error.message), error);
    return result;
  }

  request<C extends Command>(command: C) {
    return this.control<Result<C>>({ op: "request", command });
  }

  stats() { return this.control<Stats>({ op: "stats" }); }
  snapshot(sessionId: string) { return this.request({ type: "GetSnapshot", sessionId }); }

  async stop(crash = false) {
    const child = this.process;
    if (!child) return;
    this.process = undefined;
    if (crash) child.stdin!.write('{"op":"crash"}\n');
    else child.stdin!.end();
    try {
      await deadline(this.exit, 20000);
      if (!crash) assert.equal(child.exitCode, 0);
    } catch (err) {
      child.kill("SIGKILL");
      throw err;
    }
  }
}

export async function pair(run: (a: Machine, b: Machine) => Promise<void>) {
  const host = E1_A!;
  const remote = ssh(host, 'mktemp -d "$HOME/e1.XXXXXXXX"');
  assert(/^\/[\w./-]+\/e1\.\w{8}$/.test(remote));
  const a = new Machine(remote, true);
  const b = new Machine(mkdtempSync(resolve("../e1-")), false);
  let tunnel = "";
  const interrupt = () => { a.stop().catch(console.error); b.stop().catch(console.error); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await b.start();
    if (!direct) {
      const forward = remote + "/tunnel:127.0.0.1:" + b.port;
      ssh("-O", "forward", "-R", forward, host);
      tunnel = forward;
    }
    await a.start();
    await run(a, b);
  } finally {
    try {
      await Promise.all([a.stop(), b.stop()]);
    } finally {
      try {
        if (tunnel) ssh("-O", "cancel", "-R", tunnel, host);
      } finally {
        rmSync(b.home, { recursive: true, force: true });
        ssh(host, "rm -rf -- " + quote(remote));
      }
    }
  }
}
