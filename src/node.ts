// 安装包用 Electron 自带的 Node 运行 daemon。再次启动自己的程序时要带上这个变量，
// 其他子进程不能继承它，否则用户在会话里运行的 Electron 程序也会被当成 Node。
export const nodeEnv: Record<string, string> = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
/** 插件进程启动后同样去掉这个变量，不传给它再启动的命令。 */
export const nodeArgs = process.versions.electron
  ? ["--import", "data:text/javascript,delete process.env.ELECTRON_RUN_AS_NODE"] : [];
