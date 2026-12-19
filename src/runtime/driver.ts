// 参考 Paseo agent-sdk-types.ts，按 Tenon v1 收敛接口。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import type {
  ApprovalDecision, ApprovalRequested, MessageFinal, Project, QuestionAsked, Runtime,
  RuntimeCapabilities, Session, TextDelta, ToolFinished, ToolStarted, Turn, TurnEnded,
  UsageUpdated,
} from "@tenonade/protocol";

export interface OpenSession {
  readonly session: Readonly<Session>;
  readonly project: Readonly<Project>;
  /** 仅限本次打开操作。取消时驱动须释放未交付的原生会话。 */
  readonly signal: AbortSignal;
}

export interface RuntimeDriver extends Pick<Runtime, "harness" | "accountId" | "capabilities"> {
  /** 打开时取得原生 ID，后续事件从 sendTurn 交付。 */
  startSession(input: OpenSession): Promise<RuntimeSession>;
  /** 声明 resume 时必须实现。无法续接则拒绝，不新建替代会话。 */
  resumeSession?(input: OpenSession, nativeSessionId: string): Promise<RuntimeSession>;
}

// 驱动只填自己的载荷。会话、轮次、序号、审批和问答的 ID 均由内核分配。
type Payload<T> = T extends unknown ? Omit<T, "seq" | "sessionId" | "runId" | "turnId"> : never;
export type RuntimeEvent = Payload<
  TextDelta | MessageFinal | ToolStarted | ToolFinished | UsageUpdated | TurnEnded
>;

export interface TurnCallbacks {
  /** 中断或关闭后触发，等待中的权限和问答 Promise 也会被拒绝。 */
  readonly signal: AbortSignal;
  requestPermission(input: Pick<ApprovalRequested, "prompt" | "toolCallId">): Promise<ApprovalDecision>;
  askQuestion(input: Pick<QuestionAsked, "prompt" | "options">): Promise<string>;
}

export interface RuntimeSession {
  readonly nativeSessionId: string;
  /** 活动会话可以收窄驱动声明的能力，缺省沿用驱动的声明。 */
  readonly capabilities?: Partial<RuntimeCapabilities>;
  /** 一次只跑一轮。最后恰好 yield 一个 TurnEnded，进程意外退出时为 failed。 */
  sendTurn(turn: Readonly<Turn>, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent>;
  /** 收到原生用户消息确认后才 resolve，内核负责记录这条用户消息。 */
  steerTurn?(turnId: string, text: string, signal: AbortSignal): Promise<void>;
  /** 中断已被原生端接受时 resolve，不能等审批回调返回。 */
  cancelTurn(turnId: string, signal: AbortSignal): Promise<void>;
  /** 释放进程、流和回调，保留可 resume 的原生历史。 */
  close(): Promise<void>;
}
