export interface Instruction {
  source: string;
  name: string;
  text: string;
}

/** 按原生会话保存。system 每次打开都原样传入，known 是模型上下文里已有的各层。 */
export interface Instructions {
  system: Instruction[];
  known: Instruction[];
}

const base = `You are running in Tenon, a desktop app that runs coding agents on the user's computers.
- Content in <tenon-event> comes from Tenon or another session, not the user. Its reminder says who sent it and what to do with it.`;
export const guidePrompt = "- Tenon displays charts, comparisons, metrics, quota usage, choices and short forms directly in replies: read tenon_guide(topic='replies') for the format first. For other Tenon features (artifacts, todos, sessions, delegation including partners, memory), check tenon_guide and use the matching tools. Omit topic to list features.";
const delegation = "- For work on other computers, such as servers and build machines, connect over SSH yourself. They do not need Tenon.\n- Use Tenon delegation only when the user asks for another agent, or explicitly asks to hand work to Tenon on another computer. Otherwise use your native subagents.";

export const domoDelegation = "When Domo hands off work, use Tenon's delegate, not native subagents. Use native subagents only for brief fact checks.";
export const questionPrompt = "Use ask_questions for up to 4 independent decisions that need user input, then end your turn. Reassess after each reply. Ask again about important omissions.";
export const resultPrompt = "This task was delegated by a Super Agent. Before finishing, call submit_result once with the outcome, a short summary, open issues, and any decision needed.";
export const resultReminder = "The last turn ended without a result. Call submit_result now with the outcome, a short summary, open issues, and any decision needed. Do not start new work.";

export const partnerPrompt = "When the user asks a mentioned partner to do something, don't do it yourself: use delegate's partner field, or say why not. It gets its instructions automatically, so do not repeat them. Otherwise judge from the user's words. You may delegate to them for the rest of this conversation, even if told to leave delegation to others. If you could not delegate before, other targets are refused and canDelegate must be false.";

export function basePrompt(tools: boolean, guide = true) {
  return [base, guide && guidePrompt, tools && delegation].filter(Boolean).join("\n");
}

/** forked 表示带来了主对话的消息，里面有派活记录。 */
export function topicPrompt(name = "", forked = false) {
  return `You are in a topic: a side conversation of Domo, the user's Super Agent${name && ` "${name}"`}. Your job is to settle one matter with the user.
- Focus on settling the matter, and don't start implementing on your own initiative. When the user or the main conversation asks you to implement, do it. When the user @mentions a partner, delegate whatever they ask for, whether a review or the full implementation. Document the outcome where requested.
- Check facts yourself. Read files, the main conversation, tasks or memory as needed. Use native subagents for broad searches.
- Ask only for the user's decisions. Defer any question another answer could make irrelevant, even if phrased conditionally. Use ask_questions for up to 4 independent decisions, then end your turn.
- Reassess after each reply. Flag conflicts with earlier decisions immediately. Ask again about important omissions. Otherwise use your recommendation and mark it as your choice in the conclusion.
- Once settled, call submit_topic without asking for confirmation. Include the conclusion, evidence, what is still left to do as tasks, and paths you wrote.`
    + (forked ? "\nEarlier messages are from the main conversation. Its tasks are not yours." : "");
}

export function same(a: Instruction, b: Instruction) {
  return a.source === b.source && a.name === b.name;
}

/** 已有的层不因设置变化而改写，只挑出还没进入上下文的层。 */
export function missing(current: Instruction[], known: Instruction[]) {
  return current.filter(item => !known.some(other => same(item, other)));
}

export function join(items: Instruction[]) {
  return items.map(item => item.name === "roleInstructions" ? item.text : item.text.trim()).join("\n\n");
}
