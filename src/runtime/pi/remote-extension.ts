import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createBashToolDefinition, createEditToolDefinition, createMcpExtension, createReadToolDefinition,
  createToolSearchExtension, createWriteToolDefinition, parseFrontmatter, type Pi, type Skill, type Tool } from "@earendil-works/pi-coding-agent";
import type { HostChunk, HostExit } from "@tenonade/protocol";
import type { HostCall, HostReply } from "./remote.js";

type Call = HostCall extends infer T ? T extends { id: string } ? Omit<T, "id"> : never : never;
type Files = Record<string, string>;

// A 对单条命令的上限。
const maxSeconds = 600;
// 与 Pi 相同，每个目录只取第一个存在的。
const contextNames = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const signatures: [RegExp, string][] = [[/^\x89PNG/, "image/png"], [/^\xff\xd8\xff/, "image/jpeg"],
  [/^GIF8[79]a/, "image/gif"], [/^RIFF[^]{4}WEBP/, "image/webp"], [/^BM[^]{4}\0{4}/, "image/bmp"]];

const pending = new Map<string, PromiseWithResolvers<any> & { part?: (part: HostChunk | HostExit) => void }>();
const send = (call: HostCall) => { process.send!(call); };

function request(call: Call, part?: (part: HostChunk | HostExit) => void, id: string = randomUUID()) {
  const entry = { ...Promise.withResolvers<any>(), part };
  pending.set(id, entry);
  try { send({ ...call, id } as HostCall); } catch (error) { entry.reject(error); }
  return entry.promise.finally(() => pending.delete(id));
}

const sha = (content: Buffer) => createHash("sha256").update(content).digest("hex");

async function load(path: string) {
  try {
    return Buffer.from(await request({ type: "read", path }), "base64");
  } catch (error) {
    // Pi 按 code 区分文件不存在和其他错误。
    throw Object.assign(error as Error, { code: /^E[A-Z]+/.exec((error as Error).message)?.[0] });
  }
}

/** 一次工具调用里的检查、读取和写入都针对同一份内容。 */
function file() {
  let content: Buffer;
  return {
    access: async (path: string) => { content = await load(path); },
    readFile: async () => content,
    detectImageMimeType: async () => {
      const head = content.toString("latin1", 0, 16);
      return signatures.find(([pattern]) => pattern.test(head))?.[1];
    },
    writeFile: (path: string, text: string) => request({ type: "write", path, text, expected: sha(content) }),
  };
}

async function overwrite(path: string, text: string) {
  const before = await load(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  await request({ type: "write", path, text, expected: before && sha(before) });
}

async function exec(command: string, _cwd: string, { onData, signal, timeout = maxSeconds }: { onData(data: Buffer): void; signal?: AbortSignal; timeout?: number }) {
  if (signal?.aborted) throw new Error("aborted");
  const id = randomUUID(), seconds = Math.min(timeout, maxSeconds);
  const cancel = () => { if (process.connected) send({ type: "cancel", id }); };
  signal?.addEventListener("abort", cancel, { once: true });
  let exit: HostExit | undefined;
  try {
    await request({ type: "exec", command, timeoutMs: Math.round(seconds * 1000) }, part => {
      if (part.type === "exit") exit = part;
      else onData(Buffer.from(part.text));
    }, id);
  } finally { signal?.removeEventListener("abort", cancel); }
  // 这两种报错的写法是 Pi 的约定，由它换成给模型的说明。
  if (exit?.cancelled) throw new Error("aborted");
  if (exit?.timedOut) throw new Error("timeout:" + seconds);
  return { exitCode: exit?.code ?? null };
}

/** 输出过长时 Pi 把全文存成本机临时文件。搬到 A，模型才能按路径读取。 */
async function moveOutput(text: string) {
  const name = text.match(/pi-bash-[0-9a-f]{16}\.log/g)?.at(-1);
  const local = name && join(tmpdir(), name);
  if (!local || !text.includes(local)) return text;
  let target = "/tmp/" + name;
  try {
    await request({ type: "write", path: target, text: await readFile(local, "utf8") });
  } catch (error) { target = `unavailable (${(error as Error).message})`; }
  await rm(local, { force: true });
  return text.replaceAll(local, () => target);
}

function findContext(files: Files, dirs: string[], repo?: string) {
  const found = dirs.flatMap(dir => contextNames.map(name => join(dir, name)).find(path => path in files) ?? []);
  // 工作树放在主仓库里时，两边是同一份规则，只取工作树的。
  const main = repo && /^gitdir: (.+)\/\.git\/worktrees\//.exec(files[join(repo, ".git")] ?? "")?.[1];
  const own = found.find(path => dirname(path) === repo);
  return found.filter(path => !(main && own && path === join(main, basename(own))))
    .map(path => ({ path, content: files[path]!.replace(/^\uFEFF/, "") }));
}

function findSkills(files: Files, dirs: string[]) {
  const skills = new Map<string, Skill>();
  const roots = Object.keys(files).filter(path => basename(path) === "SKILL.md").map(path => dirname(path) + "/");
  for (const dir of dirs) {
    for (const filePath of Object.keys(files).filter(path => path.startsWith(dir + "/")).sort()) {
      const baseDir = dirname(filePath);
      // 技能目录里面的 SKILL.md 是它的附件。
      if (roots.some(root => baseDir.startsWith(root))) continue;
      try {
        const { name = basename(baseDir), description, "disable-model-invocation": manual } = parseFrontmatter(files[filePath]!).frontmatter;
        if (typeof description !== "string" || !description.trim() || skills.has(String(name))) continue;
        skills.set(String(name), { name: String(name), description, filePath, baseDir, disableModelInvocation: manual === true });
      } catch { /* 与 Pi 相同，跳过格式错误的技能。 */ }
    }
  }
  return skills;
}

/** 由 pi --extension 加载。同名工具替换内置工具，只换底层操作，名称、参数和返回格式都来自 Pi。 */
export default async function register(pi: Pi) {
  process.on("message", (reply: HostReply) => {
    const entry = pending.get(reply.id);
    if (reply.type === "part") entry?.part?.(reply.part);
    else if (reply.type === "done") entry?.resolve(reply.result);
    else entry?.reject(new Error(reply.message));
  });
  process.on("disconnect", () => { for (const { reject } of pending.values()) reject(new Error("Remote Run disconnected")); });

  const project = async (rules: string[], skillDirs: string[]) =>
    await request({ type: "project", rules, skillDirs }) as { cwd: string; files: Files };
  const { cwd } = await project([], []);
  const dirs = [cwd];
  while (dirname(dirs[0]!) !== dirs[0]) dirs.unshift(dirname(dirs[0]!));
  const { files } = await project(dirs.flatMap(dir => [...contextNames, ".git", ".git/HEAD"].map(name => join(dir, name))), []);
  const repo = dirs.findLast(dir => join(dir, ".git") in files || join(dir, ".git/HEAD") in files);
  const contextFiles = findContext(files, dirs, repo);
  // 不在仓库里时只看项目目录，免得把 A 用户主目录的技能当成项目的。
  const skillDirs = [join(cwd, ".pi/skills"), ...dirs.slice(repo ? dirs.indexOf(repo) : -1).reverse().map(dir => join(dir, ".agents/skills"))];
  const skills = findSkills((await project([join(cwd, ".pi/skills/*.md"), ...skillDirs.map(dir => join(dir, "**/SKILL.md"))], skillDirs)).files, skillDirs);

  const replace = (create: () => Tool, note = "") => {
    const tool = create();
    pi.registerTool({ ...tool, description: tool.description + note, async execute(id, input, signal, update, context) {
      if (/^~(\/|$)/.test(input.path ?? "")) {
        let home = "";
        await exec('printf %s "$HOME"', cwd, { onData: data => { home += data; }, signal });
        input = { ...input, path: home + input.path.slice(1) };
      }
      // Pi 按 context.cwd 解析相对路径，那是 B 上的占位目录。
      return create().execute(id, input, signal, update, Object.create(context, { cwd: { value: cwd } }));
    } });
  };
  replace(() => createReadToolDefinition(cwd, { operations: file() }));
  replace(() => createEditToolDefinition(cwd, { operations: file() }));
  replace(() => createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: overwrite } }));
  replace(() => {
    const bash = createBashToolDefinition(cwd, { exposeSessionEnvironment: false, operations: { exec } });
    return { ...bash, async execute(...args) {
      try {
        const result = await bash.execute(...args);
        for (const block of result.content) if (block.text) block.text = await moveOutput(block.text);
        return result;
      } catch (error) { throw new Error(await moveOutput((error as Error).message)); }
    } };
  }, ` Commands are stopped after ${maxSeconds} seconds at most, and background processes are stopped when the command ends.`);

  // 只连接 Tenon 注册的服务，不读 B 用户的 mcp.json。
  createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) })(pi);
  createToolSearchExtension()(pi);

  // Pi 会从本机磁盘展开技能命令，这里先换成 A 上的内容。
  pi.on("input", async ({ text }) => {
    const [, name, args] = /^\/skill:(\S+)\s*([^]*)$/.exec(text) ?? [];
    const skill = name && skills.get(name);
    if (!skill) return;
    const body = parseFrontmatter((await load(skill.filePath)).toString()).body.trim();
    const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
    return { action: "transform", text: args ? `${block}\n\n${args.trim()}` : block };
  });

  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    // customPrompt 来自 B 用户的 SYSTEM.md。
    Object.assign(options, { cwd, contextFiles, skills: [...skills.values()], customPrompt: undefined });
    options.sections.docs = "Pi's own documentation is not available in this session.";
  });
}
