import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { RuntimeCapabilities, Turn, UsageRequest } from "@tenonade/protocol";
import { taskText } from "./fixtures/task.js";
import { Items, tool } from "../src/runtime/items.js";
import type {
  OpenSession, RuntimeDriver, RuntimeEvent, RuntimeSession, TurnCallbacks,
} from "../src/runtime/driver.js";

export class FakeRuntime implements RuntimeDriver {
  readonly harness = "fake";
  readonly accountId = "test";
  systemInstructions = true;
  holdApprovals = false;
  usageRequest?: UsageRequest;
  readonly capabilities: RuntimeCapabilities = {
    resume: true, steer: true, sessionMcp: true, disableBuiltinTools: false,
    nativeRemoteExec: false, permissionRequest: true, subSessions: true, usageReport: true,
    reasoning: true, plan: true, planMode: true, subagents: true, fork: false,
    contextCompaction: true, imageInput: false, permissionModes: ["approval-required", "auto"], defaultPermissionMode: "auto",
  };
  readonly ready = Promise.withResolvers<void>();
  readonly replies: string[] = [];
  readonly turns: Turn[] = [];
  readonly resumed: string[] = [];
  readonly started: string[] = [];
  child?: ChildProcess;

  async discover(): ReturnType<NonNullable<RuntimeDriver["discover"]>> {
    return { models: [{ id: "demo", label: "Demo", optionDescriptors: [
      { type: "select", id: "effort", label: "Effort", options: [{ id: "high", label: "High" }] },
      { type: "boolean", id: "fast", label: "Fast" },
    ] }] };
  }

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
    const items = new Items();
    let text = taskText(turn.text.replace(/^<tenon-event kind="instructions">\n[\s\S]*?\n<\/tenon-event>\n/, ""));
    if (text === "large-tools") {
      for (let i = 0; i < 2501; i++) {
        const call = tool(String(i), "read", "read", null);
        yield items.put(call);
        yield items.put({ ...call, status: "completed", content: [{ type: "markdown", text: "x".repeat(500) }] });
      }
      yield { type: "TurnEnded", status: "completed" };
      return;
    }
    if (text === "compact") {
      const compaction = { type: "compaction", id: "compaction", status: "running" } as const;
      yield items.put(compaction);
      yield items.put({ ...compaction, status: "completed" });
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
    if (driver.holdApprovals && text.includes('<tenon-event kind="approval"')) text = "wait";
    if (text === "wait" || ((turn.references || turn.remoteReferences || turn.partners) && text.startsWith("wait\n"))) {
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
      const call = tool("tool", "read", "read", null, "pending");
      yield items.put(call);
      const decision = await callbacks.requestPermission({ prompt: "Read file?", tool: call, options: ["allowOnce", "deny"] });
      driver.replies.push(decision);
      yield items.put({ ...call, status: decision === "allowOnce" ? "completed" : "failed" });
      text = decision;
    }
    if (text === "ask" || text === "secret" || text === "multi") {
      const call = tool("ask", "other", "ask", null);
      yield items.put(call);
      const reply = await callbacks.askQuestion({ prompt: "Which file?", tool: call, canSkip: true,
        options: [{ id: "1", label: "a" }, { id: "2", label: "b" }], multiSelect: text === "multi",
        secret: text === "secret", allowFreeText: text !== "ask" });
      text = "type" in reply ? "skipped" : [...reply.selected.map(id => id === "1" ? "a" : "b"), reply.text].filter(Boolean).join(", ");
      driver.replies.push(text);
      yield items.put({ ...call, rawInput: { answers: text }, content: [{ type: "markdown", text }], status: "completed" });
    }
    if (text === "burst") {
      for (let i = 0; i < 5001; i++) yield* items.text(messageId, "agentMessage", "x");
      text = "x".repeat(5001);
    } else if (text === "huge") {
      text = '🦊中文\n"\\'.repeat(150_000);
      yield* items.text(messageId, "agentMessage", text);
    } else {
      yield* items.text(messageId, "agentMessage", text);
    }
    yield items.put({ type: "agentMessage", id: messageId, status: "completed", text });
    if (driver.capabilities.usageReport) yield { type: "UsageUpdated", inputTokens: 3, outputTokens: 7,
      ...(driver.usageRequest && { request: driver.usageRequest }) };
    yield { type: "TurnEnded", status: "completed" };
  }

  async steerTurn(_turnId: string, text: string) {
    if (this.driver.holdApprovals && text.startsWith('<tenon-event kind="approval"')) return;
    this.waiting?.resolve(taskText(text));
  }

  async cancelTurn() {
    this.waiting?.resolve(null);
  }

  async close() {
    this.waiting?.resolve(null);
    this.driver.child?.kill();
  }
}
