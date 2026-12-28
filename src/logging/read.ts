import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import type { LogData } from "@tenonade/protocol";

const limit = 512 * 1024;

function collect(paths: string[], now: number) {
  const rows: { time: number; line: string }[] = [];
  const since = now - 86_400_000;
  for (const path of paths) {
    let fd;
    try {
      // Windows 的日志目录已限制为当前用户。系统没有 O_NOFOLLOW，核对打开前后的文件标识。
      const entry = process.platform === "win32" ? lstatSync(path) : undefined;
      if (entry && !entry.isFile()) continue;
      fd = openSync(path, entry ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) continue;
      if (entry ? entry.dev !== stat.dev || entry.ino !== stat.ino : stat.uid !== process.getuid?.()) continue;
      const lines = readFileSync(fd, "utf8").split("\n");
      // 正在追加或上次异常退出时，末尾可能只有半行。
      lines.pop();
      for (const line of lines) {
        const time = JSON.parse(line).time;
        if (time >= since && time <= now) rows.push({ time, line });
      }
    } catch (err) {
      // 取到路径后，轮转或清理可能已删除文件。
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  rows.sort((a, b) => a.time - b.time);
  return Buffer.from(rows.length ? rows.map(row => row.line).join("\n") + "\n" : "");
}

function compress(input: Buffer): LogData {
  const full = gzipSync(input);
  if (full.length <= limit) return { type: "LogData", data: full.toString("base64"), truncated: false };

  // 先按实际压缩率估算起点，再按整行二分。已用足 99% 时省去后续的重复压缩。
  let low = 0, high = input.length;
  let probe = Math.floor(input.length * (1 - limit / full.length));
  let best = gzipSync("");
  while (low < high) {
    const start = input.indexOf(10, probe) + 1;
    const data = gzipSync(input.subarray(start));
    if (data.length > limit) low = start;
    else {
      best = data;
      if (data.length >= limit * 0.99) break;
      high = probe;
    }
    probe = Math.floor((low + high) / 2);
  }
  return { type: "LogData", data: best.toString("base64"), truncated: true };
}

// 排序、解析和多次压缩都留在独立线程，不占用写日志的队列。
if (!isMainThread && workerData?.kind === "readLogs") {
  parentPort!.postMessage(compress(collect(workerData.paths, workerData.now)));
}

export function readLogs(paths: string[], now: number): Promise<LogData> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: "readLogs", paths, now } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Log export stopped")));
  });
}
