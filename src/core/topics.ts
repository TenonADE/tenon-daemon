import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type {
  AskQuestions, OpenTopic, ProposeTopics, Request, SendTurn, Session, SubmitTopic, TodoSummary, TopicProposalItem, TopicProposalRef, TopicResultItem,
} from "@tenonade/protocol";
import { remoteKinds } from "../plugins/workbench.js";
import { requireConfig } from "../runtime/registry.js";
import type { NewEvent } from "../storage/store.js";
import { collectContext, contextBudget } from "./context.js";
import { delegatedTitle } from "./delegation.js";
import { checkCancelled, fail, isNotLoggedIn, RequestError } from "./errors.js";
import { capture, saveOpened, type Opened } from "./fork.js";
import { tenonEvent } from "./history.js";
import { redacted, type ActiveTurn, type Runs } from "./runs.js";

const maxTasks = 10;

interface Host {
  exclusive: <T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>, code: string) => Promise<T>;
  waiting: (id: string) => boolean;
  opened: (session: Session) => void;
  checkFirst: (session: Session, command: SendTurn, signal: AbortSignal) => Promise<{ todo?: TodoSummary }>;
  send: (command: SendTurn, opener?: ActiveTurn["opener"], checked?: { todo?: TodoSummary }) => Promise<unknown>;
  release: (ids: string[]) => Promise<void>;
  notify: (id: string) => void;
}

/** 总管的话题：从主对话开出，聊定后把结论交回去。 */
export class Topics {
  private readonly starting = new Map<string, Promise<Session>>();

  constructor(private readonly runs: Runs, private readonly host: Host) {}

  async open(request: Request, command: OpenTopic, signal: AbortSignal) {
    const { store, plugins } = this.runs;
    const main = store.session(command.sessionId);
    if (main.topicOf) fail("Forbidden", "Topics cannot open topics");
    if (!plugins.coordinates(main.plugins)) fail("Forbidden", "Only Domo sessions have topics");
    if (!command.proposal) return this.create(request, command, main, signal);
    const { item, topic } = this.proposed(main.id, command.proposal);
    if (topic.topicSessionId) {
      const session = store.session(topic.topicSessionId);
      if (!command.proposal.retryFirstMessage || topic.firstMessageStatus !== "failed") return session;
      // 交给驱动之前先收起重发入口，重复点击、重连或崩溃恢复都不能再投递。
      topic.firstMessageStatus = "unconfirmed";
      store.commit(main.id, [{ type: "ItemUpdated", item }], { request, result: session });
      return this.sendFirst(session, command);
    }
    if (command.proposal.retryFirstMessage) fail("InvalidArguments", "Topic has not started");
    // 同一项提议只创建一次，其余请求等它的结果。
    const key = JSON.stringify([main.id, command.proposal.itemId, command.proposal.topicId]);
    const pending = this.starting.get(key) ??
      this.create(request, command, main, signal).finally(() => this.starting.delete(key));
    this.starting.set(key, pending);
    return pending;
  }

  private proposed(sessionId: string, { itemId, topicId }: TopicProposalRef) {
    const item = this.runs.store.item(sessionId, itemId);
    const topic = item?.type === "topicProposal" && item.topics.find(topic => topic.id === topicId);
    if (!topic) fail("NotFound", "Unknown topic proposal");
    return { item: item as TopicProposalItem, topic };
  }

  private async create(request: Request, command: OpenTopic, main: Session, signal: AbortSignal) {
    const { continueFrom, archivePrevious } = command;
    let topic: { session: Session; checked?: { todo?: TodoSummary } };
    if (continueFrom) {
      const previous = this.runs.store.session(continueFrom);
      if (previous.topicOf !== main.id) fail("InvalidArguments", "continueFrom is not a topic of this Domo");
      topic = await this.host.exclusive(previous.id, signal, operation => {
        if (this.host.waiting(previous.id)) fail("SessionBusy", "Waiting for an approval or a native subtask");
        return this.start(request, command, main, operation, previous);
      }, "SessionBusy");
      if (archivePrevious) await this.host.release([previous.id]);
    } else topic = await this.start(request, command, main, signal);
    this.host.opened(topic.session);
    return this.sendFirst(topic.session, command, topic.checked);
  }

  private async sendFirst(topic: Session, { sessionId, proposal, message }: OpenTopic, checked?: { todo?: TodoSummary }) {
    const opener = proposal && { sessionId, settled: (accepted: boolean) => {
      const { item, topic } = this.proposed(sessionId, proposal);
      if (accepted) delete topic.firstMessageStatus;
      else topic.firstMessageStatus = "failed";
      this.runs.store.commit(sessionId, [{ type: "ItemUpdated", item }]);
    } };
    if (proposal) message = { text: this.proposed(sessionId, proposal).topic.message };
    if (message) {
      await this.host.send({ type: "SendTurn", sessionId: topic.id, ...message }, opener, checked).catch(error => {
        opener?.settled(false);
        this.runs.store.commit(topic.id, [{ type: "ItemAdded", item: { type: "error", id: randomUUID(), status: "failed", retryable: true,
          message: "First message not sent: " + (error instanceof RequestError ? error.message : "Runtime unavailable") } }]);
      });
    }
    return topic;
  }

  private async start(request: Request, command: OpenTopic, main: Session, signal: AbortSignal, previous?: Session) {
    const { runs } = this;
    const { store } = runs;
    const { at, proposal, archivePrevious } = command;
    const runtimeId = command.runtimeId ?? main.runtimeId;
    const remote = command.runtimeId === undefined ? main.remote : undefined;
    const title = proposal ? this.proposed(main.id, proposal).topic.title : command.title;
    const session: Session = {
      type: "Session", kind: "main", readOnly: false, id: randomUUID(), projectId: main.projectId, runtimeId, config: command.config ?? {}, topicOf: main.id,
      canDelegate: false, unattended: false, plugins: main.plugins!.filter(binding => !runs.plugins.coordinates([binding])),
      ...(remote && { remote }), ...(title && { title, titleSource: proposal ? "delegation" : "user" }),
    };
    const runtime = await runs.discover(session, signal);
    if (!command.config) {
      // 换了 Agent 只带权限，它没有这一档时用默认的。
      const { permissionMode } = main.config;
      if (runtimeId === main.runtimeId && remote === main.remote) session.config = main.config;
      else if (permissionMode && runtime.capabilities.permissionModes.includes(permissionMode)) session.config = { permissionMode };
    }
    requireConfig(runtime, session.config);
    const message = !proposal && command.message;
    const resourceKinds = remoteKinds(command.message?.resourceReferences);
    const options = message && resourceKinds.length ? {
      resourceKinds, references: !!(message.references || message.remoteReferences), addressed: !!message.references,
      partners: message.partners?.map(p => p.id), requireTools: !!message.partners,
    } : {};
    const drafts: NewEvent[] = [];
    let opened: Opened;
    // 记忆和任务清单以话题的身份收集，和它平时读取时一样只读。
    const source = at ? { ...main, topicOf: main.id } : previous;
    if (source) {
      const point = at && capture(store, source.id, at);
      const prefix = point?.prefix ?? Array.from(store.work.messages(source.id), row => row.message);
      try {
        const { item, replay } = await collectContext(runs, source, "manual", signal, prefix);
        if (point) {
          session.forkedFrom = { sessionId: source.id, at: at!, throughSeq: point.throughSeq, method: "replay",
            replayBudgetTokens: contextBudget, replayedTokens: item.estimatedTokens };
        }
        drafts.push({ type: "ItemAdded", item });
        opened = { live: await runs.open(session, signal, { runtime, replay, ...options }), prefix, replay };
      } catch (error) {
        checkCancelled(signal);
        if (isNotLoggedIn(error)) throw error;
        fail("ContextRefreshFailed", error instanceof RequestError ? error.message : "Runtime start failed");
      }
    } else opened = { live: await runs.open(session, signal, { runtime, ...options }) };
    try {
      checkCancelled(signal);
      const others: { sessionId: string; drafts: NewEvent[] }[] = [];
      if (previous && archivePrevious) {
        others.push({ sessionId: previous.id, drafts: [{ type: "SessionUpdated", session: { ...store.session(previous.id), archived: true } }] });
      }
      if (proposal) {
        // 打开期间同一条提议里的其他项可能已经开始，写回前重新读取。
        const { item, topic } = this.proposed(main.id, proposal);
        topic.topicSessionId = session.id;
        topic.firstMessageStatus = "unconfirmed";
        others.push({ sessionId: main.id, drafts: [{ type: "ItemUpdated", item }] });
      }
      const checked = message && resourceKinds.length
        ? await this.host.checkFirst(session, { type: "SendTurn", sessionId: session.id, ...message }, signal) : undefined;
      saveOpened(runs, request, session, opened, drafts, others);
      return { session, checked };
    } catch (error) {
      await opened.live.native.close();
      throw error;
    }
  }

  private active(sessionId: string) {
    return this.runs.live.get(sessionId)?.active ?? fail("TurnNotActive", "No active turn");
  }

  propose(request: Request, { sessionId, topics }: ProposeTopics) {
    const active = this.active(sessionId);
    const safe = redacted(this.runs.store, active);
    const items = topics.map(({ title, message, toDecide }) =>
      ({ id: randomUUID(), title: safe(title, 80), message: safe(message, 2000), toDecide: safe(toDecide, 300) }));
    const result = { type: "Ok" } as const;
    this.runs.store.commit(sessionId, [{ type: "ItemAdded", item: { type: "topicProposal", id: randomUUID(), turnId: active.turn.id,
      status: "completed", topics: items as TopicProposalItem["topics"] } }], { request, result });
    return result;
  }

  private requireNoQuestions(sessionId: string) {
    if (this.runs.store.work.pendingQuestions(sessionId)) fail("SessionBusy", "Questions are waiting for the user. End your turn");
  }

  ask(request: Request, { sessionId, questions: input }: AskQuestions) {
    const { store } = this.runs;
    const active = this.active(sessionId);
    this.requireNoQuestions(sessionId);
    const safe = redacted(store, active);
    const questions = structuredClone(input);
    for (const entry of questions) {
      entry.question = safe(entry.question, 300);
      entry.title = safe(entry.title, 30);
      for (const option of entry.options) {
        option.label = safe(option.label, 80);
        option.description = safe(option.description, 200);
      }
      if (new Set(entry.options.map(o => o.label.trim())).size !== entry.options.length) {
        fail("InvalidArguments", "Use distinct option labels without sensitive data");
      }
    }
    const result = { type: "Ok" } as const;
    store.commit(sessionId, [{ type: "ItemAdded", item: {
      type: "questionBatch", id: randomUUID(), turnId: active.turn.id, status: "pending", questions,
    } }], { request, result });
    // 工具调用也能证明原生端已收到本轮输入，即使还没有输出消息。
    active.dialogs.callbacks.inputAccepted?.(true);
    return result;
  }

  submit(request: Request, { sessionId, ...submission }: SubmitTopic) {
    const { store } = this.runs;
    const active = this.active(sessionId);
    this.requireNoQuestions(sessionId);
    if (!store.work.userSpoke(sessionId)) {
      fail("InvalidArguments", "The user has not sent a message in this topic yet. Discuss it with them before handing back");
    }
    const topic = store.session(sessionId);
    const mainSessionId = topic.topicOf!;
    const root = this.runs.projectRoot(topic);
    const { files, tasks } = submission;
    for (const file of files ?? []) if (!existsSync(resolve(root, file))) fail("InvalidArguments", "File not found: " + file);
    const safe = redacted(store, active);
    const previous = store.work.topicResult(sessionId);
    const recordPath = previous?.recordPath ?? createRecord(root, topic.title);
    const item: TopicResultItem = {
      type: "topicResult", id: randomUUID(), status: "completed", topicSessionId: sessionId, mainSessionId,
      revision: (previous?.revision ?? 0) + 1, conclusion: safe(submission.conclusion, 4000), recordPath, ...(files && { files }),
      ...(submission.evidence && { evidence: submission.evidence.map(text => safe(text, 1000)) as TopicResultItem["evidence"] }),
      ...(submission.noEvidenceReason && { noEvidenceReason: safe(submission.noEvidenceReason, 300) }),
      ...(tasks && { tasks: tasks.map(({ title, request, decision }) => ({ title: safe(title, 80), request: safe(request, 1000),
        ...(decision && { decision: safe(decision, 300) }) })) as TopicResultItem["tasks"] }),
    };
    writeRecord(root, topic.title, item, store.work.quotes(sessionId));
    const result = { type: "Ok" } as const;
    store.commitBatch([
      { sessionId, drafts: [{ type: "ItemAdded", item: { ...item, turnId: active.turn.id } }] },
      { sessionId: mainSessionId, drafts: [{ type: "ItemAdded", item }] },
    ], { request, result }, () => store.work.addTopicMessage(mainSessionId, sessionId, item.id,
      JSON.stringify({ conclusion: item.conclusion, tasks: item.tasks, recordPath })));
    this.host.notify(mainSessionId);
    return result;
  }

  /** 送给主对话的交回消息。送出时才附上未结束的委派，排队期间的变化也算在内。 */
  resultMessage(mainSessionId: string, body: string, itemId: string) {
    const { store } = this.runs;
    const { topicSessionId } = store.item(mainSessionId, itemId) as TopicResultItem;
    const tasks = [...store.work.unfinishedIn(mainSessionId), ...store.work.unfinishedIn(topicSessionId)];
    const unfinishedTasks = tasks.slice(-maxTasks).map(({ task, delegation: { id, parentSessionId, childSessionId, targetPeerId } }) => {
      const title = delegatedTitle(task);
      // 委派 ID 归话题，主对话用会话 ID 跟进任务。
      if (parentSessionId === topicSessionId) return { title, ...(childSessionId && { sessionId: childSessionId }), fromTopic: true };
      return { title, ...(childSessionId && !targetPeerId ? { sessionId: childSessionId } : { delegationId: id }) };
    });
    return tenonEvent("topic_result", JSON.stringify({ ...JSON.parse(body), ...(tasks.length && { unfinishedTasks }),
      ...(tasks.length > maxTasks && { moreUnfinishedTasks: tasks.length - maxTasks }) }));
  }
}

/** 标题可以是任意文字，只留能做目录名的部分。 */
export function recordName(title = "", date = new Date()) {
  const name = Array.from(title.normalize("NFC").replace(/[\p{C}\p{Z}\s/\\:*?"<>|]+/gu, "-")).slice(0, 40).join("").replace(/^[-.]+|[-.]+$/g, "");
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, "0")).join("-");
  return day + "-" + (name || "topic");
}

function createRecord(root: string, title?: string) {
  const parent = join(root, "topics");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const name = recordName(title);
  for (let n = 1; ; n++) {
    const path = join(parent, n === 1 ? name : `${name}-${n}`);
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function writeRecord(root: string, title = "Topic", item: TopicResultItem, quotes: { text: string; time?: number }[]) {
  const { recordPath, conclusion, evidence, noEvidenceReason, tasks, files } = item;
  mkdirSync(recordPath, { recursive: true, mode: 0o700 });
  // 模型可以写这个目录。目录被换成链接时不跟过去，文件用改名替换，不写进链接指向的位置。
  if (realpathSync(recordPath) !== join(realpathSync(root), recordPath.slice(root.length))) {
    fail("WorkspaceUnavailable", "Topic record directory is a link");
  }
  const list = (heading: string, lines?: string[]) => lines?.length ? `\n## ${heading}\n\n${lines.map(line => `- ${line.replaceAll("\n", "\n  ")}`).join("\n")}\n` : "";
  const contents = {
    "conclusion.md": `# ${title}\n\n${conclusion}\n${list("Next steps", tasks?.map(({ title, request, decision }) => `${title}: ${request}${decision ? `\nTo decide: ${decision}` : ""}`))}${list("Files", files)}`,
    "evidence.md": `# Evidence\n${evidence ? list("Sources", evidence) : `\nNone: ${noEvidenceReason}\n`}`,
    "quotes.md": "# What the user said\n" + quotes.map(({ text, time }) =>
      `\n## ${time === undefined ? "Message" : new Date(time).toISOString()}\n\n${text}\n`).join(""),
  };
  for (const [name, content] of Object.entries(contents)) {
    const temporary = join(recordPath, `.${name}.${randomUUID()}`);
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(recordPath, name));
  }
}
