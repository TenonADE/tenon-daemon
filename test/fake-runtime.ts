import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { RuntimeCapabilities, Turn } from "@tenonade/protocol";
import type {
  OpenSession, RuntimeDriver, RuntimeEvent, RuntimeSession, TurnCallbacks,
} from "../src/runtime/driver.js";

export class FakeRuntime implements RuntimeDriver {
  readonly harness = "fake";
  readonly accountId = "test";
  readonly capabilities: RuntimeCapabilities = {
    resume: true, steer: true, sessionMcp: false, disableBuiltinTools: false,
    nativeRemoteExec: false, permissionRequest: true, subSessions: false, usageReport: true,
  };
  readonly ready = Promise.withResolvers<void>();
  readonly replies: string[] = [];
  readonly turns: Turn[] = [];
  readonly resumed: string[] = [];
  readonly started: string[] = [];
  child?: ChildProcess;

  async startSession(_input: OpenSession) {
    const id = randomUUID();
    this.started.push(id);
    return new FakeSession(this, id);
  }

  async resumeSession(_input: OpenSession, id: string) {
    if (!this.started.includes(id)) throw new Error("Unknown native session");
    this.resumed.push(id);
    return new FakeSession(this, id);
  }
}

class FakeSession implements RuntimeSession {
  private waiting?: PromiseWithResolvers<string | null>;

  constructor(private driver: FakeRuntime, readonly nativeSessionId: string) {}

  async *sendTurn(turn: Turn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    const { driver } = this;
    driver.turns.push(turn);
    const messageId = randomUUID();
    let text = turn.text;
    if (text === "large-tools") {
      for (let i = 0; i < 2501; i++) {
        yield { type: "ToolStarted", toolCallId: String(i), name: "read" };
        yield { type: "ToolFinished", toolCallId: String(i), success: true, output: "x".repeat(500) };
      }
      yield { type: "TurnEnded", status: "completed" };
      return;
    }
    if (text === "crash") {
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      driver.child = child;
      const exited = once(child, "exit");
      await once(child, "spawn");
      driver.ready.resolve();
      await exited;
      yield { type: "TurnEnded", status: "failed", reason: "Process exited" };
      return;
    }
    if (text === "wait") {
      this.waiting = Promise.withResolvers<string | null>();
      driver.ready.resolve();
      const result = await this.waiting.promise;
      if (result === null) {
        yield { type: "TurnEnded", status: "cancelled" };
        return;
      }
      text = result;
    }
    if (text === "approve") {
      yield { type: "ToolStarted", toolCallId: turn.id, name: "read" };
      const decision = await callbacks.requestPermission({ prompt: "Read file?", toolCallId: turn.id });
      driver.replies.push(decision);
      yield { type: "ToolFinished", toolCallId: turn.id, success: decision === "allow" };
      text = decision;
    }
    if (text === "ask") {
      text = await callbacks.askQuestion({ prompt: "Which file?", options: ["a", "b"] });
      driver.replies.push(text);
    }
    if (text === "burst") {
      for (let i = 0; i < 5001; i++) yield { type: "TextDelta", messageId, delta: "x" };
      text = "x".repeat(5001);
    } else {
      yield { type: "TextDelta", messageId, delta: text };
    }
    yield { type: "MessageFinal", messageId, role: "assistant", text };
    if (driver.capabilities.usageReport) yield { type: "UsageUpdated", inputTokens: 3, outputTokens: 7 };
    yield { type: "TurnEnded", status: "completed" };
  }

  async steerTurn(_turnId: string, text: string) {
    this.waiting?.resolve(text);
  }

  async cancelTurn() {
    this.waiting?.resolve(null);
  }

  async close() {
    this.waiting?.resolve(null);
    this.driver.child?.kill();
  }
}
