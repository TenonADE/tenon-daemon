import type {
  ApprovalDecision, McpElicitation, McpFormField, McpFormValue, QuestionAnswer, QuestionOption,
} from "@tenonade/protocol";
import type { Question, RuntimeTool, TurnCallbacks } from "./driver.js";
import { object, string, type Fields } from "./stdio.js";

type Reply = { action: "accept" | "decline" | "cancel"; content?: Record<string, McpFormValue>; _meta?: { persist: string } };
type Binding = {
  field: McpFormField;
  values?: Map<string, string | number | boolean>;
  format?: string;
};
const actions: QuestionOption[] = [
  { id: "accept", label: "Accept" }, { id: "decline", label: "Decline" }, { id: "cancel", label: "Cancel" },
];

function safeUrl(raw: unknown) {
  if (typeof raw !== "string" || !/^https?:\/\/[^\s/][^\s]*$/i.test(raw) || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (!url.hostname || url.username || url.password || raw.includes("\\")) return;
  // URL 会成为可回放的题面。有认证票据的目标不能裁剪后让用户确认另一个地址。
  if (url.hash || [...url.searchParams.keys()].some(key => /token|password|secret|ticket|signature|code|key|state|auth|session|^sig$/i.test(key))) return;
  if (url.pathname.split("/").some(part => /^[A-Za-z0-9._~-]{40,}$/.test(part))) return;
  return url.href;
}

function bounds(data: Fields, lower: string, upper: string, count = true) {
  const valid = (n: unknown) => n == null || typeof n === "number" && Number.isFinite(n) &&
    (!count || Number.isSafeInteger(n) && n >= 0);
  const a = data[lower], b = data[upper];
  if (!valid(a) || !valid(b) || typeof a === "number" && typeof b === "number" && a > b) return;
  return { ...(a == null ? {} : { [lower]: a }), ...(b == null ? {} : { [upper]: b }) };
}

function fieldBinding(key: string, schema: Fields, required: boolean, secret: boolean): Binding | undefined | null {
  const label = string(schema.title) ?? key;
  const base = { label, description: string(schema.description), required };
  const multi = schema.type === "array";
  const item = multi ? object(schema.items) : schema;
  if ([schema, item].some(s => ["$ref", "allOf", "not", "if", "pattern", "multipleOf", "exclusiveMinimum",
    "exclusiveMaximum", "const"].some(k => s[k] != null))) return;
  const format = string(item.format);
  if (format && !["password", "date", "date-time", "email", "uri"].includes(format)) return;
  const choices = item.enum ?? item.oneOf ?? item.anyOf;
  if (choices != null) {
    if (!Array.isArray(choices) || !choices.length ||
        [item.enum, item.oneOf, item.anyOf].filter(v => v != null).length !== 1) return;
    // 枚举仍须遵守原始数值、长度和格式约束，只向客户端提供可提交的值。
    if (!bounds(item, "minimum", "maximum", false) || !bounds(item, "minLength", "maxLength")) return;
    const options: QuestionOption[] = [];
    const values = new Map<string, string | number | boolean>();
    const seen = new Set<unknown>();
    for (const [index, choice] of choices.entries()) {
      const value = typeof choice === "object" ? object(choice).const : choice;
      if (typeof value !== "string" && (multi || typeof value !== "boolean" && !Number.isFinite(value))) return;
      if (item.type && item.type !== typeof value && !(item.type === "integer" && Number.isSafeInteger(value))) return;
      if (typeof value === "number" && (typeof item.minimum === "number" && value < item.minimum ||
          typeof item.maximum === "number" && value > item.maximum)) continue;
      if (typeof value === "string") {
        const length = [...value].length;
        if (typeof item.minLength === "number" && length < item.minLength ||
            typeof item.maxLength === "number" && length > item.maxLength || !validFormat(format, value)) continue;
      }
      const id = secret ? "option:" + index : string(value) ?? "option:" + index;
      if (values.has(id) || seen.has(value)) return;
      seen.add(value);
      const enumName = Array.isArray(item.enumNames) ? string(item.enumNames[index]) : undefined;
      const name = string(object(choice).title) ?? enumName;
      // 敏感枚举不能回退到原生值。即使字段可选，也要拒绝无法安全展示的表单。
      if (secret && (!name?.trim() || value !== "" && name.includes(String(value)))) return null;
      options.push({ id, label: name ?? (value === "" ? id : String(value)) });
      values.set(id, value);
    }
    const limits = multi ? bounds(schema, "minItems", "maxItems") : {};
    const [first, ...rest] = options;
    if (!first || !limits || Number(schema.minItems) > options.length) return;
    return { field: { ...base, kind: multi ? "multiSelect" : "select", options: [first, ...rest], ...limits }, values };
  }
  const kind = schema.type;
  if (kind === "boolean") return { field: { ...base, kind } };
  if (kind === "integer" || kind === "number") {
    const limits = bounds(schema, "minimum", "maximum", false);
    if (limits) return { field: { ...base, kind, ...limits } };
  }
  if (kind === "string") {
    const limits = bounds(schema, "minLength", "maxLength");
    if (limits) return { field: { ...base, kind, ...limits }, format };
  }
}

// 仅检查已知原生约束，不编译或执行外部 Schema。协议通用约束由 canRespondToItem 先校验。
function validFormat(format: string | undefined, value: McpFormValue): boolean {
  if (typeof value !== "string") return true;
  if (format === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (format === "uri") return URL.canParse(value);
  if (format === "date") return /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
  if (format === "date-time") return /^\d{4}-\d\d-\d\dT.+(Z|[+-]\d\d:\d\d)$/i.test(value) &&
    validFormat("date", value.slice(0, 10)) && Number.isFinite(Date.parse(value));
  return true;
}

function sensitive(field: Fields) {
  return field.writeOnly === true || field.secret === true || field.isSecret === true || field.format === "password";
}

function form(serverName: string, schema: Fields, marked: boolean) {
  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return;
  if (["$ref", "oneOf", "anyOf", "allOf", "if", "not", "dependencies", "dependentRequired", "dependentSchemas",
    "minProperties", "maxProperties", "patternProperties"].some(key => schema[key] != null)) return;
  const required = schema.required ?? [];
  if (!Array.isArray(required) || !required.every(key => typeof key === "string" && Object.hasOwn(schema.properties!, key))) return;
  const bindings = new Map<string, Binding>();
  const properties = Object.entries(schema.properties);
  // 整份表单共用一个密文标记，排在密码字段之前的枚举也不能暴露原生值。
  const secret = marked || sensitive(schema) || properties.some(([key, value]) => {
    const field = object(value);
    return sensitive(field) || sensitive(object(field.items)) ||
      /password|passphrase|secret|token|api[_-]?key|密[码钥]/i.test(key + " " + (string(field.title) ?? ""));
  });
  for (const [key, value] of properties) {
    const binding = fieldBinding(key, object(value), required.includes(key), secret);
    if (!binding || !key) {
      if (binding === null || required.includes(key)) return;
      continue;
    }
    bindings.set(key, binding);
  }
  const fields = Object.fromEntries([...bindings].map(([key, binding]) => [key, binding.field]));
  const elicitation: McpElicitation = { type: "form", serverName, fields };
  const validate = ({ mcpContent }: QuestionAnswer) => !mcpContent || Object.entries(mcpContent).every(([key, value]) => {
    const binding = bindings.get(key);
    if (!binding || !validFormat(binding.format, value)) return false;
    const { values } = binding;
    return !values || (Array.isArray(value) ? value.every(id => values.has(id)) : values.has(String(value)));
  });
  function decode(content: NonNullable<QuestionAnswer["mcpContent"]>) {
    return Object.fromEntries(Object.entries(content).map(([key, value]) => {
      const values = bindings.get(key)?.values;
      if (!values) return [key, value];
      return [key, Array.isArray(value) ? value.map(id => values.get(id) as string) : values.get(String(value))!];
    }));
  }
  return { elicitation, secret, validate, decode };
}

export async function elicit(
  params: Fields, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal,
  context: { route?: string; source?: string; synthetic?: boolean } = {},
): Promise<Reply> {
  const serverName = string(params.serverName) ?? context.source;
  const unsupported = (): Reply => {
    callbacks.unsupportedElicitation?.(context.route);
    return { action: "decline" };
  };
  if (!serverName) return unsupported();
  const prompt = string(params.message) ?? serverName;
  const { route, synthetic } = context;
  const base = { tool, signal, route, synthetic, prompt };
  let question: Question;
  let parsed: ReturnType<typeof form>;
  if (params.mode === "url") {
    const url = safeUrl(params.url);
    if (!url) return unsupported();
    question = { ...base, secret: false, options: actions, multiSelect: false, allowFreeText: false,
      elicitation: { type: "url", serverName, url } };
  } else {
    if (params.mode != null && !["form", "openai/form", "openaiForm"].includes(String(params.mode))) return unsupported();
    const schema = object(params.requestedSchema);
    parsed = form(serverName, schema, params.secret === true);
    if (!parsed) return unsupported();
    const meta = object(params._meta);
    // 空表单本身仍是问题，只有原生明确标识的工具授权才允许走审批。
    if (!Object.keys(object(schema.properties)).length && (meta.codex_approval_kind === "mcp_tool_call" ||
        meta["anthropic/permissionDisplay"])) {
      const options: [ApprovalDecision, ...ApprovalDecision[]] = ["allowOnce"];
      const persist = Array.isArray(meta.persist) ? meta.persist : [];
      if (persist.includes("session")) options.push("allowSession");
      if (persist.includes("always")) options.push("allowAlways");
      options.push("deny", "cancel");
      const scope = [prompt, string(meta.tool_name), string(params.description),
        options.includes("allowAlways") && "allowAlways saves a native rule"].filter(Boolean).join("\n");
      const decision = await callbacks.requestPermission({ ...base, prompt: scope, mcpServerName: serverName, options });
      if (decision === "cancel" || decision === "deny") return { action: decision === "cancel" ? "cancel" : "decline" };
      const duration = decision === "allowAlways" ? "always" : decision === "allowSession" ? "session" : undefined;
      return { action: "accept", content: {}, ...(duration ? { _meta: { persist: duration } } : {}) };
    }
    question = { ...base, options: actions, multiSelect: false, allowFreeText: false,
      elicitation: parsed.elicitation, secret: parsed.secret, validate: parsed.validate, decodeContent: parsed.decode };
  }
  const answer = await callbacks.askQuestion(question);
  signal.throwIfAborted();
  const action = answer.selected[0];
  if (action === "accept") return parsed ? { action, content: parsed.decode(answer.mcpContent!) } : { action };
  return { action: action === "decline" ? "decline" : "cancel" };
}
