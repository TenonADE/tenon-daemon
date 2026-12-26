import { hash, randomUUID } from "node:crypto";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type { DiffContent } from "@tenonade/protocol";
import { changeDiff } from "./diff.js";
import type { RemoteHost } from "./driver.js";

type Input = Record<string, any>;
export interface ToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
  /** PDF 正文的 base64。各 harness 交给模型的方式不同，由驱动处理。 */
  pdf?: string;
  /** 只供界面使用，不发给模型。 */
  detail?: { diff?: DiffContent; stdout?: string; exitCode?: number; interrupted?: boolean };
}

const readLimit = 100_000, bashLimit = 30_000, searchLimit = 20_000;
const images: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });
const schema = (required: string[], properties: Record<string, Record<string, string | string[]>>) => ({ type: "object" as const, properties, required });

export const remoteTools = [
  {
    name: "Read", readOnly: true,
    description: `Reads a file on the project computer. Results use cat -n format, with line numbers starting at 1.
- Reads up to ${readLimit} characters. A longer file comes as its first page. Use offset and limit to read other parts.
- Also reads images (PNG, JPG, GIF, WebP) and whole PDFs, up to 8 MiB, and presents them visually. Jupyter notebooks come as their JSON source.
- Reads files only. Use Bash to list a directory. Read independent files in parallel.`,
    inputSchema: schema(["file_path"], {
      file_path: str("The absolute path to the file to read"),
      offset: num("The line number to start reading from. Only provide if the file is too large to read at once"),
      limit: num("The number of lines to read. Only provide if the file is too large to read at once"),
    }),
  },
  {
    name: "Write",
    description: "Writes a file on the project computer, overwriting it if it exists. You must Read an existing file in this conversation before overwriting it, or the call will fail. For partial changes, use Edit instead.",
    inputSchema: schema(["file_path", "content"], {
      file_path: str("The absolute path to the file to write (must be absolute, not relative)"), content: str("The content to write to the file"),
    }),
  },
  {
    name: "Edit",
    description: `Performs exact string replacement in a file on the project computer.
- You must Read the file in this conversation before editing, or the call will fail.
- old_string must match the file exactly, including indentation, and be unique, unless replace_all is set. Strip the Read line prefix (line number and tab) before matching.`,
    inputSchema: schema(["file_path", "old_string", "new_string"], {
      file_path: str("The absolute path to the file to modify"), old_string: str("The text to replace"),
      new_string: str("The text to replace it with (must be different from old_string)"),
      replace_all: bool("Replace all occurrences of old_string (default false)"),
    }),
  },
  {
    name: "Bash",
    description: `Executes a bash command on the project computer and returns its output.
- The working directory persists between calls inside the project, but shell state (env vars, functions) does not. In a subagent every call starts in the project root.
- timeout is in milliseconds: default 120000, max 600000. Output over ${bashLimit} characters is shortened in the middle.
- run_in_background is not supported, and processes left running with & are stopped when the command ends. To keep working during a long command, run it in the foreground of a background subagent.
- Use it for git, builds, tests and scripts. Prefer Read, Edit, Write, Grep and Glob for files.`,
    inputSchema: schema(["command"], {
      command: str("The command to execute"), timeout: num("Optional timeout in milliseconds (max 600000)"),
      description: str("Clear, concise description of what this command does in active voice, 5-10 words"),
    }),
  },
  {
    name: "Grep", readOnly: true,
    description: "Searches file contents on the project computer with ripgrep. Supports full regex syntax and respects .gitignore.",
    inputSchema: schema(["pattern"], {
      pattern: str("The regular expression pattern to search for in file contents"),
      path: str("File or directory to search in. Defaults to the project root"),
      glob: str('Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")'),
      output_mode: { type: "string", enum: ["content", "files_with_matches", "count"], description: 'Defaults to "files_with_matches"' },
      "-B": num("Lines to show before each match. Requires output_mode: \"content\""),
      "-A": num("Lines to show after each match. Requires output_mode: \"content\""),
      "-C": num("Alias for context"), context: num("Lines to show before and after each match. Requires output_mode: \"content\""),
      "-n": bool("Show line numbers. Requires output_mode: \"content\". Defaults to true"), "-i": bool("Case insensitive search"),
      "-o": bool("Print only the matched parts. Requires output_mode: \"content\""),
      type: str("File type to search, such as js, py or rust"),
      head_limit: num("Limit output to the first N lines or entries. Defaults to 250. Pass 0 for unlimited"),
      offset: num("Skip the first N lines or entries before applying head_limit. Defaults to 0"),
      multiline: bool("Let . match newlines and patterns span lines. Default: false"),
    }),
  },
  {
    name: "Glob", readOnly: true,
    description: 'Finds files on the project computer by glob pattern such as "**/*.js" or "src/**/*.ts". Respects .gitignore and returns up to 100 paths.',
    inputSchema: schema(["pattern"], {
      pattern: str("The glob pattern to match files against"), path: str("The directory to search in. Defaults to the project root"),
    }),
  },
];

const text = (value: string, detail?: ToolResult["detail"]): ToolResult => ({ content: [{ type: "text", text: value }], detail });
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export const missing = (error: unknown) => (error as Error).message.startsWith("ENOENT");

export function inside(root: string, path: string) {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}

function shorten(value: string, limit: number) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit / 2)}\n\n... [${value.length - limit} characters truncated] ...\n\n${value.slice(-limit / 2)}`;
}

/** 与原生文件和命令工具同名、同参数，全部经 host 在 A 上执行。工作目录按会话记录，读过的内容按 agent 记录。 */
export class RemoteTools {
  private readonly seen = new Map<string, string>();
  private shell: string;

  constructor(private readonly host: RemoteHost, private readonly cwd: string) { this.shell = cwd; }

  get currentCwd() { return this.shell; }

  /** 搜索实际落在哪个目录或文件上，权限判断与执行共用。 */
  target(name: string, input: Input) {
    if (name !== "Glob") return resolve(this.cwd, input.file_path ?? input.path ?? ".");
    const parts = String(input.pattern).split("/");
    const wild = parts.findIndex(part => /[*?[{]/.test(part));
    return resolve(this.cwd, input.path ?? ".", parts.slice(0, wild < 0 ? -1 : wild).join("/") || (isAbsolute(input.pattern) ? "/" : "."));
  }

  async call(name: string, input: Input, options: { signal: AbortSignal; agent?: string }): Promise<ToolResult> {
    try {
      switch (name) {
        case "Read": return await this.read(input, options.agent);
        case "Write": return await this.write(input, options.agent);
        case "Edit": return await this.edit(input, options.agent);
        case "Bash": return await this.bash(input, options);
        case "Grep": return await this.grep(input);
        case "Glob": return await this.glob(input);
        default: throw new Error("Unknown tool " + name);
      }
    } catch (error) {
      const message = missing(error) ? `File does not exist. Note: the project root is ${this.cwd}.` : (error as Error).message;
      return { ...text(message), isError: true };
    }
  }

  private async read({ file_path, offset = 1, limit }: Input, agent?: string) {
    const path = resolve(this.cwd, file_path);
    const mimeType = images[extname(path).toLowerCase()];
    if (mimeType) return { content: [{ type: "image" as const, data: (await this.host.readBinary(path)).toString("base64"), mimeType }] };
    if (extname(path).toLowerCase() === ".pdf") {
      return { ...text(`PDF file read: ${path}`), pdf: (await this.host.readBinary(path)).toString("base64") };
    }
    const content = await this.host.readFile(path);
    if (content.slice(0, 8192).includes("\0")) throw new Error("This tool cannot read binary files. Use Bash to inspect the file.");
    this.seen.set(agent + ":" + path, hash("sha256", content));
    if (!content) return text("<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>");
    const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
    const start = Math.max(offset, 1) - 1;
    if (start >= lines.length) {
      return text(`<system-reminder>Warning: the file exists but is shorter than the provided offset (${offset}). The file has ${lines.length} lines.</system-reminder>`);
    }
    const wanted = lines.slice(start, limit && start + limit);
    let end = 0, size = 0;
    while (end < wanted.length && (!end || size + wanted[end]!.length < readLimit)) size += wanted[end++]!.length + 8;
    const page = wanted.slice(0, end).map((line, i) => `${start + i + 1}\t${line}`).join("\n").slice(0, readLimit + 8);
    return text(end < wanted.length || size > readLimit + 8
      ? `${page}\n\n[Partial view: lines ${start + 1}-${start + end} of ${lines.length}. Use offset and limit to read the rest.]` : page);
  }

  /** 要覆盖的内容必须读过，且之后没有变化。文件不存在时返回 null。 */
  private async known(path: string, agent?: string) {
    let content;
    try { content = await this.host.readFile(path); } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    const seen = this.seen.get(agent + ":" + path);
    if (!seen) throw new Error("File has not been read yet. Read it first before writing to it.");
    if (seen !== hash("sha256", content)) {
      throw new Error("File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.");
    }
    // 非 UTF-8 的字节解码时已经丢失，写回会损坏文件。
    if (/[\0\uFFFD]/.test(content)) throw new Error("The file is not valid UTF-8 text. Use Bash to change it.");
    return content;
  }

  private async save(path: string, before: string | null, after: string, agent?: string) {
    await this.host.writeFile(path, after, before === null ? undefined : hash("sha256", before));
    this.seen.set(agent + ":" + path, hash("sha256", after));
    return text(before === null ? `File created successfully at: ${path}` : `The file ${path} has been updated successfully.`,
      { diff: changeDiff(path, before, after) });
  }

  private async write({ file_path, content }: Input, agent?: string) {
    const path = resolve(this.cwd, file_path);
    return this.save(path, await this.known(path, agent), content, agent);
  }

  private async edit({ file_path, old_string: old, new_string: next, replace_all: all }: Input, agent?: string) {
    const path = resolve(this.cwd, file_path);
    if (old === next) throw new Error("No changes to make: old_string and new_string are exactly the same.");
    const before = await this.known(path, agent);
    if (!old) {
      if (before) throw new Error("Cannot create new file - file already exists.");
      return this.save(path, before, next, agent);
    }
    if (before === null) throw new Error("ENOENT");
    // 模型看到的是 LF，按文件原来的换行写回。
    const crlf = before.includes("\r\n");
    const content = crlf ? before.replaceAll("\r\n", "\n") : before;
    const count = content.split(old).length - 1;
    if (!count) throw new Error(`String to replace not found in file.\nString: ${old}`);
    if (count > 1 && !all) {
      throw new Error(`Found ${count} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one, provide more context to uniquely identify it.\nString: ${old}`);
    }
    const after = content.replaceAll(old, () => next);
    return this.save(path, before, crlf ? after.replaceAll("\n", "\r\n") : after, agent);
  }

  private async bash({ command, timeout, run_in_background }: Input, { signal, agent }: { signal: AbortSignal; agent?: string }): Promise<ToolResult> {
    if (run_in_background) {
      throw new Error("run_in_background is not supported on the project computer. The command was not started. Run it in the foreground with a timeout of up to 600000 ms, or from a background subagent.");
    }
    const id = randomUUID(), start = agent ? this.cwd : this.shell;
    const cancel = () => this.host.cancel(id);
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    let output = "", code: number | undefined, timedOut = false, interrupted = false;
    const limit = Math.min(timeout ?? 120_000, 600_000);
    try {
      // 退出时附上最后所在的目录，命令自己的退出码不变。
      const script = `trap 'printf "%s" "${id}$PWD"' EXIT\ncd ${quote(start)} 2>/dev/null\n${command}`;
      for await (const part of this.host.exec(id, script, limit)) {
        if (part.type === "chunk") output += part.text;
        else ({ code, timedOut, cancelled: interrupted } = part);
      }
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    const mark = output.lastIndexOf(id);
    const end = mark < 0 ? start : output.slice(mark + id.length);
    if (mark >= 0) output = output.slice(0, mark);
    output = output.trimEnd();
    let shown = shorten(output, bashLimit);
    const moved = agent ? end !== start : !inside(this.cwd, end);
    if (!agent) this.shell = moved ? this.cwd : end;
    if (moved) shown += `\nShell cwd was reset to ${this.cwd}`;
    const failed = timedOut ? `Command timed out after ${limit} ms` : interrupted ? "Command was interrupted" : code !== 0 && `Exit code ${code ?? "unknown (killed by a signal)"}`;
    return { ...text(failed ? `${failed}\n${shown}` : shown.trim() || "(Bash completed with no output)", { stdout: output, exitCode: code, interrupted }),
      isError: Boolean(failed) };
  }

  /** 项目内的结果写成相对路径，与原生一致。 */
  private lines(output: string) {
    return output.split("\n").filter(Boolean).map(line => line.startsWith("./") ? line.slice(2) : line.startsWith(this.cwd + "/") ? line.slice(this.cwd.length + 1) : line);
  }

  private async grep(input: Input) {
    const { pattern, path, glob, output_mode: mode = "files_with_matches", type, head_limit: limit = 250, offset = 0, multiline } = input;
    const content = mode === "content", around = input["-C"] ?? input.context;
    const output = await this.host.grep({
      pattern, path, fileType: type, multiline, ignoreCase: input["-i"],
      // 逗号或空格分隔的多个模式合成一个。
      glob: glob && /[\s,](?![^{]*\})/.test(glob) ? `{${glob.split(/[\s,]+(?![^{]*\})/).filter(Boolean).join(",")}}` : glob,
      ...(content ? { before: input["-B"] ?? around, after: input["-A"] ?? around, onlyMatching: input["-o"] }
        : { output: mode === "count" ? "count" as const : "files" as const }),
    });
    const all = this.lines(output);
    if (!all.length) return text(content ? "No matches found" : "No files found");
    const shown = all.slice(offset, limit ? offset + limit : undefined)
      .map(line => content && input["-n"] === false ? line.replace(/^(.+?)([:-])\d+[:-]/, "$1$2") : line);
    const rest = all.length > offset + shown.length || offset ? `\n\n[Showing ${shown.length} of ${all.length} lines, offset ${offset}]` : "";
    return text((mode === "files_with_matches" ? `Found ${all.length} files\n` : "") + shorten(shown.join("\n"), searchLimit) + rest);
  }

  private async glob(input: Input) {
    const dir = this.target("Glob", input);
    const rest = relative(dir, resolve(this.cwd, input.path ?? ".", input.pattern));
    // 模式含 / 时相对项目根目录。项目外的目录写不成相对模式，只按末段过滤。
    const pattern = !rest.includes("/") ? rest : inside(this.cwd, dir) ? join(relative(this.cwd, dir), rest) : "**/" + rest;
    const files = this.lines(await this.host.glob(pattern, dir)).sort();
    if (!files.length) return text("No files found");
    return text(files.slice(0, 100).join("\n") +
      (files.length > 100 ? "\n(Results are truncated. Consider using a more specific path or pattern.)" : ""));
  }
}
