#!/bin/bash
# 在 daemon 根目录执行 bash test/fixtures/old-data/generate.sh v0.2.0-alpha.9
# 使用该版本对应的 protocol 和依赖。本地没有标签时，第二个参数传已核实的标签提交。
set -euo pipefail
export SAMPLE="$PWD/test/fixtures/old-data/${1:?tag}.sql"
export REV
REV=$(git rev-parse --verify "${2:-$1}^{commit}")
dir=$(mktemp -d ./g.XXXXXX)
trap 'rm -rf "$dir"' EXIT
git archive "$REV" src test package.json | tar -xf - -C "$dir"
cat > "$dir/test/generate.test.ts" <<'TS'
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { it, expect, vi } from "vitest";
import { bossPlugin } from "./helpers.js";
import { launch } from "./socket.js";

it("生成升级样本", async () => {
  const { home, files, client, create, runtime } = await launch();
  execFileSync("git", ["init", "-q", "-b", "sample", home]);
  const runtimeId = runtime.id;
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const boss = await client.request({ type: "CreateSession", runtimeId, title: "图书馆",
    plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const topic = await client.request({ type: "OpenTopic", sessionId: boss.id, message: { text: "讨论借阅期限" } });
  const { id: sessionId } = await create();
  const attachmentId = crypto.randomUUID();
  await client.request({ type: "UploadAttachment", attachmentId, name: "list.txt", size: 4, offset: 0, data: "Ym9vaw==" });
  await client.request({ type: "SendTurn", sessionId, text: "整理借阅记录", attachments: [attachmentId] });
  const completed = (id: string) => vi.waitFor(async () => {
    const snap = await client.request({ type: "GetSnapshot", sessionId: id });
    expect(snap.entities.at(-1)).toMatchObject({ type: "Turn", status: "completed" });
  });
  await completed(topic.id);
  await completed(sessionId);
  const child = await client.request({ type: "Delegate", sessionId, delegationId: "books", targetRuntimeId: runtimeId,
    canDelegate: false, task: "核对借阅编号", notification: "none" });
  await completed(child.childSessionId!);
  const pending = await create();
  await client.request({ type: "SendTurn", sessionId: pending.id, text: "approve" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: pending.id })).items)
    .toContainEqual(expect.objectContaining({ type: "approval", status: "pending" })));

  const sql = (query: string) => execFileSync("sqlite3", [files.database, query], { encoding: "utf8" });
  const dump = sql(".dump").replaceAll(home, "/sample").replaceAll(client.device!.name, "Library");
  expect(dump).not.toMatch(/\/Users\/|\/home\/|\/private\/|\.tenon-/);
  writeFileSync(process.env.SAMPLE!, `-- daemon ${process.env.REV}\nPRAGMA user_version=${sql("PRAGMA user_version").trim()};\n${dump}`, { flag: "wx" });
});
TS
(cd "$dir" && ../node_modules/.bin/vitest run test/generate.test.ts)
