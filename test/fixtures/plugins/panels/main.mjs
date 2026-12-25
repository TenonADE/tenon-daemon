// 只用于测试。calls.ndjson 记下收到的每条消息，panel.message 的文字决定做什么。
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync("starts", process.pid + "\n");
if (existsSync("crash")) process.exit(1);

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const waiting = new Map();
let nextId = 0;
const request = (method, params) => new Promise((resolve, reject) => {
  const id = "p" + nextId++;
  waiting.set(id, { resolve, reject });
  send({ id, method, params });
});
const items = [{ id: "one", title: { zh: "第一项", en: "First item" }, detail: { zh: "正在处理", en: "In progress" }, tone: "running", actions: ["remove"] },
  { id: "two", title: { zh: "说明文件", en: "Read me" }, detail: "README.md", icon: "file", link: { type: "file", path: "README.md" }, actions: ["remove"] }];

function view({ viewId, context }) {
  if (viewId === "form") return { type: "form", text: { zh: "填好后会出现在列表里。", en: "New items appear in the list." }, actionId: "add" };
  if (viewId === "detail") {
    return { type: "detail", text: { zh: "这个任务使用的目录。", en: "The folder this task uses." }, fields: [
      { label: { zh: "目录", en: "Folder" }, value: context.cwd ?? "-" }] };
  }
  return { type: "list", items, actions: ["add"], empty: { zh: "还没有内容", en: "Nothing here yet" } };
}

async function message({ streamId, payload }) {
  const [kind, count, size] = String(payload.text ?? "").split(":");
  const push = payload => request("host.panelMessage", { streamId, payload });
  if (kind === "crash") process.exit(3);
  if (kind === "close") return request("host.closePanel", { streamId, reason: "done" });
  if (kind === "keep") return send({ method: "keepAlive", params: count === "idle" ? { active: true, busy: false } : { active: count === "on" } });
  if (kind === "read") {
    const command = { type: "GetSnapshot", sessionId: count };
    return push(await request("host.request", { command }).then(snapshot => ({ read: snapshot.sessionId }), error => ({ error })));
  }
  if (kind === "burst") {
    const results = await Promise.allSettled(Array.from({ length: Number(count) }, (_, n) => push({ n })));
    return void appendFileSync("burst", JSON.stringify(results.map(r => r.reason ?? "ok")) + "\n");
  }
  if (kind === "flood") {
    for (let n = 0; n < Number(count); n++) {
      await push({ n, data: "x".repeat(Number(size ?? 0)) });
      appendFileSync("sent", n + "\n");
    }
    return;
  }
  await push(payload);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, error, result } = JSON.parse(line);
  if (method) appendFileSync("calls.ndjson", line + "\n");
  switch (method) {
    case undefined: {
      const call = waiting.get(id);
      waiting.delete(id);
      if (error) call.reject(error.message);
      else call.resolve(result);
      break;
    }
    case "initialize": case "shutdown": send({ id, result: null }); break;
    case "view.get": send({ id, result: { content: view(params) } }); break;
    case "action.invoke":
      if (params.actionId === "add") items.push({ id: String(items.length + 1), title: params.values.title, actions: ["remove"] });
      else items.splice(items.findIndex(item => item.id === params.itemId), 1);
      send({ method: "view.changed", params: { viewId: "list" } });
      send({ id, result: { type: "PluginActionResult", text: "" } });
      break;
    case "panel.open":
      if (params.state?.refuse) send({ id, error: { code: -32000, message: "refused" } });
      else if (params.state?.early) {
        const push = payload => request("host.panelMessage", { streamId: params.streamId, payload });
        push({ early: true }).catch(error => {
          // 回复和消息一次写出，daemon 会在同一批数据里读到。
          process.stdout.cork();
          send({ id, result: null });
          push({ error }).catch(() => {});
          process.stdout.uncork();
        });
      } else if (!params.state?.hang) send({ id, result: null });
      break;
    case "panel.message": message(params).catch(() => {}); break;
  }
}
