/** 只由 Pi 进程加载的扩展使用，运行时来自用户安装的 Pi。这里只声明用到的部分，按 1.11.0 核对。 */
declare module "@earendil-works/pi-coding-agent" {
  type Input = Record<string, any>;
  interface Tool {
    name: string;
    description: string;
    execute(id: string, input: Input, signal: AbortSignal | undefined, update: unknown, context: object): Promise<{ content: { type: string; text?: string }[] }>;
  }
  interface FileOperations {
    access(path: string): Promise<void>;
    readFile(path: string): Promise<Buffer>;
  }
  export interface Skill { name: string; description: string; filePath: string; baseDir: string; disableModelInvocation: boolean }
  export interface Pi {
    registerTool(tool: Tool): void;
    on(event: "input", handler: (event: { text: string }) => Promise<{ action: "transform"; text: string } | undefined>): void;
    on(event: "before_agent_start", handler: (event: { systemPromptOptions: Input }) => void): void;
  }
  export function createReadToolDefinition(cwd: string, options: {
    operations: FileOperations & { detectImageMimeType(path: string): Promise<string | undefined> };
  }): Tool;
  export function createEditToolDefinition(cwd: string, options: {
    operations: FileOperations & { writeFile(path: string, content: string): Promise<void> };
  }): Tool;
  export function createWriteToolDefinition(cwd: string, options: {
    operations: { mkdir(path: string): Promise<void>; writeFile(path: string, content: string): Promise<void> };
  }): Tool;
  export function createBashToolDefinition(cwd: string, options: {
    exposeSessionEnvironment: boolean;
    operations: { exec(command: string, cwd: string, options: { onData(data: Buffer): void; signal?: AbortSignal; timeout?: number }): Promise<{ exitCode: number | null }> };
  }): Tool;
  export function createMcpExtension(options: { loadConfig(): { servers: never[]; errors: never[] } }): (pi: Pi) => void;
  export function createToolSearchExtension(): (pi: Pi) => void;
  export function parseFrontmatter(text: string): { frontmatter: Input; body: string };
}
