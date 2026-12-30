// 接口参考 Paseo agent-sdk-types.ts，按 Tenon 的条目模型收敛。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import type {
  ApprovalDecision, ApprovalItem, BackgroundTask, ContextDetails, EndStatus, HostChunk, HostExit, HostGrep, ImportableSession, InputCommand, ItemDelta, PermissionMode, Project, QuotaWindow, QuestionAnswer, QuestionItem,
  ListRemoteCommands, RemoteCallback, RemoteQuestionSkip, Runtime, RuntimeCapabilities, RuntimeModel, Session, SessionConfig, SessionItem, ToolItem,
  Turn, TurnEnded, TurnError, UsageUpdated,
} from "@tenonade/protocol";

export interface RuntimeImage {
  path: string;
  mimeType: string;
}

/** images 只在会话支持图片输入时提供。正文已写明每个附件的保存路径。 */
export type RuntimeTurn = Turn & { images?: RuntimeImage[];
  /** 接着读原生端自己开始的续写，不发送输入。 */
  continues?: true };

export interface OpenSession {
  /** 远程执行的本机历史目录，按来源、会话和运行时隔离，跨 Run 保留。 */
  readonly remoteHome?: string;
  readonly remoteModel?: string;
  /** 用户附件的保存目录，原生端应能直接读取，不另行审批。 */
  readonly attachments?: string;
  readonly session: Readonly<Session>;
  /** 本次 Run 已注册的 Tenon 免审批候选。读写混合的工具还须核对参数。 */
  readonly tenonTools?: string[];
  readonly reportQuota?: (windows: QuotaWindow[]) => void;
  readonly project: Readonly<Project>;
  /** 工作目录之外可写的目录。只在原生端按目录限制写入时有用，不改变权限档位。 */
  readonly additionalDirectories?: string[];
  /** 在计划期间重启时，原生默认值可能与进入计划前的选择不同。 */
  readonly permissionBeforePlan?: PermissionMode;
  /** 不加载用户的全局规则和原生自动记忆，用于 Domo 主对话。原生端没有开关时照常加载。 */
  readonly skipUserRules?: boolean;
  /** Tenon 的说明，同一原生会话每次打开都相同。仅传给声明 systemInstructions 的驱动。 */
  readonly instructions?: string;
  /** 仅本次原生会话的 stdio 服务。ACP 用 session/new 的 mcpServers。 */
  readonly mcpServers?: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
  /** 仅限本次打开操作。取消时驱动须释放未交付的原生会话。 */
  readonly signal: AbortSignal;
}

export interface Discovery {
  models: RuntimeModel[];
  /** 用户不选模型时使用的模型。只用探测时已有的内容和用户配置得出，拿不准就不给。 */
  defaultModelId?: string;
  capabilities?: Partial<RuntimeCapabilities>;
  status?: "not-installed" | "not-logged-in";
  cliVersion?: string;
  /** 仅用于识别账号切换，不进入目录、日志和持久化存储。 */
  accountKey?: string;
}

export interface NativeFork {
  nativeSessionId: string;
  /** 驱动在原轮次内登记的原生消息或轮次标识。 */
  boundaryId: string;
  latest: boolean;
}

/** 独立的无工具调用。只提供命名或输入建议所需的片段，不传会话和项目路径。 */
export interface AssistInput {
  model: string;
  instructions: string;
  data: string;
  cwd: string;
  signal: AbortSignal;
}

/** 独立调用失败只上报分类，不透传可能含提示词或凭据的原生错误。 */
export type AssistResult = string | { kind: TurnError["kind"] | "isolation_failed" } | undefined;

/** text 用原生写法，放在消息开头就能执行。 */
export type NativeCommand = Pick<InputCommand, "name" | "description" | "argumentHint"> & { source: "runtime" | "skill"; text: string };

export type QueryCommands = (skills: ListRemoteCommands["skills"]) => Promise<NativeCommand[]>;

/** A 端驱动固定程序及参数。关联同一 Run 的 B 端只能读写标准流。 */
export type HostProgram = (cwd: string, signal: AbortSignal) => Promise<{ file: string; args: string[]; env?: NodeJS.ProcessEnv; info: string }>;

export interface RemoteProcess {
  info: string;
  stdout: AsyncIterable<Buffer>;
  write(data: Buffer): void;
  close(): void;
}

/** 路径相对 A 的会话工作目录，也可传绝对路径。除 readBinary 外，文件及输出均为 UTF-8。 */
export interface RemoteHost {
  openProcess?(signal: AbortSignal): Promise<RemoteProcess>;
  readFile(path: string): Promise<string>;
  readBinary(path: string): Promise<Buffer>;
  /** 解析符号链接后的绝对路径，文件可以还不存在。用于判断是否在项目内。 */
  resolve(path: string): Promise<string>;
  /** expected 是原文件的 SHA-256，缺省表示预期不存在。A 在写入前核对，不一致时报错且不写入。 */
  writeFile(path: string, text: string, expected?: string): Promise<void>;
  /** pattern 含 / 时相对会话工作目录，path 只缩小搜索范围。 */
  glob(pattern: string, path?: string): Promise<string>;
  grep(input: Omit<HostGrep, "type">): Promise<string>;
  /** id 在并行命令中唯一。迭代到 exit 为止，提前退出会取消命令。 */
  exec(id: string, command: string, timeoutMs?: number): AsyncIterable<HostChunk | HostExit>;
  cancel(id: string): void;
  /** 一次取指定规则文件和技能目录下的 SKILL.md，缺失的文件省略。规则路径可含通配符。
   * inside 与 rules 相同，但省略真实位置在项目外的文件，用于规则里的引用。 */
  project(rules: string[], skillDirs: string[], inside?: string[]): Promise<{
    cwd: string; platform: string; files: Record<string, string>;
  }>;
}

export type ExternalSession = Pick<ImportableSession, "nativeSessionId" | "cwd" | "updatedAt"> & {
  customTitle?: string;
  firstPrompt: string;
};

export interface ExternalTurn {
  text: string;
  startedAt: number;
  endedAt: number;
  status: "completed" | "cancelled";
  /** 按首次出现的顺序交付最终值，工具结果更新原条目。 */
  items: RuntimeItem[];
}

export interface RuntimeDriver extends Pick<Runtime, "harness" | "accountId" | "capabilities"> {
  readonly hostProgram?: HostProgram;
  /** 只读。排除空会话、子代理和内部调用，cwd 取自原生记录。 */
  listExternalSessions?(cwd: string, signal: AbortSignal): Promise<ExternalSession[]>;
  readExternalSession?(cwd: string, nativeSessionId: string, signal: AbortSignal): Promise<ExternalTurn[]>;
  /** 旧版没有保存的子 Agent 显示信息。仅读本机已有记录，缺失时省略。 */
  childHistory?(id: string, result: string): { agentName?: string; durationMs?: number } | undefined;
  readonly cli?: () => string | undefined;
  /** 新建会话时能把 instructions 追加到系统提示。未声明时由内核随消息发送。 */
  readonly systemInstructions?: boolean;
  /** 打开会话时就会请求工具清单，内核可据此核实注入。 */
  readonly waitForMcpTools?: boolean;
  /** 同一 Runtime 共享探测。daemon 关闭时取消，驱动须释放探测进程。 */
  discover?(signal: AbortSignal): Promise<Discovery>;
  refreshQuota?(signal: AbortSignal): Promise<QuotaWindow[]>;
  /** 原生会话提供输入建议，重启后也不自动另行生成。 */
  readonly nativeSuggestions?: boolean;
  /** 自动选择辅助模型时限制候选范围。 */
  canUseAssistModel?(modelId: string, currentModelId?: string): boolean;
  generateAssist?(input: AssistInput): Promise<AssistResult>;
  /** 列出在该目录开始会话时可用的命令，不得请求模型，也不得留下原生会话。做不到时改用 RuntimeSession.nativeCommands。 */
  listCommands?(cwd: string, signal: AbortSignal): Promise<NativeCommand[]>;
  /** 在 A 读取项目。需要 B 的原生解析器时只交给它技能头部。 */
  listRemoteCommands?(cwd: string | undefined, signal: AbortSignal, query: QueryCommands): Promise<NativeCommand[]>;
  /** 在 B 列举，不能开启会话或访问 A 的工具。 */
  listHostedCommands?(skills: ListRemoteCommands["skills"], signal: AbortSignal): Promise<NativeCommand[]>;
  /** 仅在原生创建前无法精确定位时返回 undefined。发出后失败不能再创建。 */
  forkSession?(input: OpenSession, point: NativeFork): Promise<RuntimeSession | undefined>;
  /** 远端执行时覆盖的能力；返回 false 表示当前版本或状态不支持远程执行。 */
  remoteCapabilities?(runtime: Runtime): Partial<RuntimeCapabilities> | false;
  /** 仅用 host 访问项目，input.project.path 是空占位目录。 */
  openRemote?(input: OpenSession, host: RemoteHost, resumeId?: string): Promise<RuntimeSession>;
  startSession(input: OpenSession): Promise<RuntimeSession>;
  resumeSession?(input: OpenSession, nativeSessionId: string): Promise<RuntimeSession>;
}

type Payload<T> = T extends unknown ? Omit<T, "seq" | "sessionId" | "turnId" | "runId"> : never;
export type RuntimeItem = Payload<Exclude<SessionItem, { type: "userMessage" | "approval" | "question" | "questionBatch" | "subagent" | "pluginActivity" | "contextRefresh" | "topicProposal" | "topicResult" }>>;
export type RuntimeTool = Payload<ToolItem>;
type Route = { route?: string };
export type RuntimeEvent =
  | (Payload<TurnEnded> & { finalText?: string })
  | (Route & (
    | { type: "ItemAdded" | "ItemUpdated"; item: RuntimeItem }
    | Payload<ItemDelta | UsageUpdated>
    | { type: "ChildStarted"; id: string; agentName?: string; task?: string; nativeSessionId?: string;
        /** 原生后台任务在父轮结束后仍会返回只读明细和终稿。 */
        watch?: (signal: AbortSignal) => AsyncIterable<RuntimeEvent> }
    | { type: "ChildEnded"; id: string; status: EndStatus; agentName?: string; durationMs?: number; task?: string; result?: string; reason?: string }
  ));

// 原生回调可以早于工具通知。随请求带上真实工具和子会话路由，内核统一分配 ID。
type Dialog = Route & { tool: RuntimeTool; signal?: AbortSignal; synthetic?: boolean };
export type Approval = Dialog & Pick<ApprovalItem, "prompt" | "options" | "mcpServerName" | "diffs" | "grant"> & {
  plan?: Extract<RuntimeItem, { type: "plan" }>;
};
export type Question = Dialog & Pick<QuestionItem, "prompt" | "options" | "multiSelect" | "allowFreeText" | "secret" | "elicitation" | "canSkip"> & {
  /** 同批异步回答由最后一题发出，以父工具的交付结果统一确认。 */
  answerDelivery?: RemoteCallback["answerDelivery"];
  validate?: (answer: QuestionAnswer) => boolean;
  /** 只供密文回显过滤器匹配原生值。映射与答案都不持久化。 */
  decodeContent?: (content: NonNullable<QuestionAnswer["mcpContent"]>) => NonNullable<QuestionAnswer["mcpContent"]>;
};

export interface TurnCallbacks {
  readonly signal: AbortSignal;
  /** 只在原生端明确接收或拒绝本轮首条输入时报告。 */
  inputAccepted?(accepted: boolean): void;
  /** 保留原轮的后台命令条目，原生进程结束或命令返回时更新终态。 */
  backgroundTool?(item: RuntimeTool): (item: RuntimeTool) => void;
  /** 未传 item 表示整轮，input 表示本轮的首条输入，其他条目使用驱动内的 ID。 */
  forkPoint?(nativeId: string, item?: "input" | { id: string }): void;
  requestPermission(input: Approval): Promise<ApprovalDecision>;
  /** 用户批准后，原生端已经恢复原来的权限。只更新当前会话，不改轮次历史。 */
  planModeExited?(permissionMode?: PermissionMode): void;
  unsupportedElicitation?(route?: string): void;
  askQuestion(input: Question): Promise<QuestionAnswer | RemoteQuestionSkip>;
}

export interface RuntimeSession {
  readonly nativeSessionId: string;
  /** 桌面展开用量明细时读取，名称列表不进入事件流。 */
  contextDetails?(signal: AbortSignal): Promise<ContextDetails | undefined>;
  /** 仅读取原生标题。首轮中可以等待推送，结束时读取最终快照。 */
  readTitle?(signal: AbortSignal, duringTurn?: boolean): Promise<string | undefined>;
  /** 仅读取该轮原生建议，不能占用下一轮的消息。 */
  readSuggestion?(turnId: string, signal: AbortSignal): Promise<string | undefined>;
  /** 一轮结束后，等原生端因后台任务有结果而自己继续。返回触发它的说明，下一轮先开始或会话关闭时返回 undefined。 */
  continued?(): Promise<string | undefined>;
  /** 轮次结束后仍有后台命令或任务在原生进程里运行。 */
  readonly background?: boolean;
  /** 子任务以 ChildStarted.id 为路由，Tenon 子会话 ID 由发起端填充。 */
  readonly backgroundTasks?: BackgroundTask[];
  stopBackgroundTask?(id: string, signal: AbortSignal): Promise<void>;
  /** 归档时关闭会话能一并停止后台命令和子会话。 */
  readonly stoppableBackground?: boolean;
  /** 原生端在两轮之间也可能报告后台状态变化。 */
  onBackgroundChange?(): void;
  readonly modelId?: string;
  /** false 表示连接已断开或原生状态不再可信，下一轮提交前必须重开。 */
  readonly alive?: boolean;
  /** 原生端确认的当前实际权限，尤其用于未指定配置的受托会话。 */
  readonly permissionMode?: PermissionMode;
  readonly capabilities?: Partial<RuntimeCapabilities>;
  readonly models?: RuntimeModel[];
  /** 原生端随会话推送的命令清单。 */
  readonly nativeCommands?: NativeCommand[];
  /** 配置由原生端接受后内核才提交新一轮，失败不消耗输入。 */
  configure?(config: SessionConfig, signal: AbortSignal, unattended?: boolean): Promise<void>;
  /** 一次只跑一轮。最后恰好 yield 一个 TurnEnded，进程意外退出时为 failed。 */
  sendTurn(turn: Readonly<RuntimeTurn>, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent>;
  /** 入队后先释放阻塞的提问，收到原生用户消息确认后才 resolve。 */
  steerTurn?(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void): Promise<void>;
  cancelTurn(turnId: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
