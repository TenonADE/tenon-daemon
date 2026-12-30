import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { lost } from "../src/core/ledger-check.js";
import type { AssistInput, AssistResult } from "../src/runtime/driver.js";
import { writePrivateJson } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin } from "./helpers.js";
import { launch } from "./socket.js";

const wait = <T>(test: () => T | Promise<T>) => vi.waitFor(test, { interval: 10, timeout: 4000 });
/** 等核对结果落定。没有别的迹象可等。 */
const settled = () => new Promise(resolve => setTimeout(resolve, 50));
const reply = (...entries: [quote: string, state: string][]) => JSON.stringify(entries.map(([quote, state]) => ({ quote, state })));

/** 交给原生端的输入去掉附加内容，FakeRuntime 按整句触发行为。 */
class Domo extends FakeRuntime {
  readonly sent: string[] = [];
  readonly generateAssist = vi.fn<(input: AssistInput) => Promise<AssistResult>>(async () => "[]");

  override async discover() {
    const result = await super.discover();
    result.models.push({ id: "demo-mini", label: "Small", optionDescriptors: [] });
    return result;
  }

  override async startSession(...args: Parameters<FakeRuntime["startSession"]>) {
    const session = await super.startSession(...args);
    const { sent } = this;
    const plain = (text: string) => text.replace(/\n\n<tenon-event kind="ledger"[^]*$/, "");
    const send = session.sendTurn.bind(session), steer = session.steerTurn.bind(session);
    session.sendTurn = (turn, callbacks) => {
      sent.push(turn.text);
      return send({ ...turn, text: plain(turn.text) }, callbacks);
    };
    session.steerTurn = async (id, text) => {
      sent.push(text);
      await steer(id, plain(text));
    };
    return session;
  }
}

async function setup() {
  const driver = new Domo();
  const { client, runtime, home } = await launch(driver);
  const path = bossPlugin(), file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, contextRefresh: true,
    session: { instructions: "Boss rules.", tools: [{ name: "task", description: "Ledger.", inputSchema: { type: "object", properties: {} } }] } } }));
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  writePrivateJson(join(home, "plugin-data", "boss", "config.json"),
    { "context.collect": { title: "Tasks", entries: ["用量缓存\nnot started"], omitted: 0, more: "Use task list." }, "turn.starting": {} });
  // 有标题，不再另外调用小模型起名。
  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId: runtime.id, title: "Domo", plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const turns = async () => (await client.request({ type: "GetSnapshot", sessionId })).entities.filter(e => e.type === "Turn");
  const start = (text: string) => client.request({ type: "SendTurn", sessionId, text });
  const idle = () => wait(async () => expect((await turns()).at(-1)!.status).not.toBe("running"));
  const steer = async (text: string) => client.request({ type: "SteerTurn", sessionId, turnId: (await turns()).at(-1)!.id, text });
  const checked = (times: number) => wait(() => expect(driver.generateAssist).toHaveBeenCalledTimes(times));
  const wakes = () => driver.sent.filter(text => text.startsWith("<tenon-event"));
  return { driver, client, sessionId, turns, start, idle, steer, checked, wakes };
}

it("只留标为漏记且原话里真有的引用，读不懂时不算查过", () => {
  const users = ["四件事：缓存、\n\"花屏\"，还有空白"];
  expect(lost("```json\n" + reply(["缓存", "recorded"], ["\"花屏\"", "lost"], ["编出来的", "lost"], ["空白", "done"]) + "\n```", users)).toEqual(["\"花屏\""]);
  expect(lost("[null, 1, {\"state\":\"lost\"}]", users)).toEqual([]);
  expect(lost("没有漏记", users)).toBeUndefined();
  expect(lost("{}", users)).toBeUndefined();
});

it("一轮正常结束后核对这轮的消息和插话，漏记的交给 Domo，补记那一轮不再核对", async () => {
  const { driver, start, steer, idle, checked, wakes, turns } = await setup();
  driver.generateAssist.mockResolvedValueOnce(reply(["相册花屏", "lost"], ["用量做缓存", "recorded"]));
  await start("wait");
  await steer("用量做缓存，相册花屏");
  await checked(1);
  const { data, model } = driver.generateAssist.mock.calls[0]![0];
  expect(model).toBe("demo-mini");
  expect(data).toContain('["wait","用量做缓存，相册花屏"]');
  expect(data).toContain("not started");
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(wakes()[0]).toContain("- 相册花屏\n");
  expect(wakes()[0]).not.toContain("用量做缓存");
  await idle();
  expect(await turns()).toHaveLength(2);
  await settled();
  expect(driver.generateAssist).toHaveBeenCalledTimes(1);
});

it("没漏记不打扰；停下的和没查成的留到下一轮一起查，查过的不再查", async () => {
  const { driver, client, sessionId, start, idle, checked, wakes, turns } = await setup();
  await start("wait");
  await client.request({ type: "CancelTurn", sessionId, turnId: (await turns()).at(-1)!.id });
  await idle();
  driver.generateAssist.mockResolvedValueOnce("看不懂");
  await start("第二件");
  await idle();
  await checked(1);
  await settled();
  await start("第三件");
  await checked(2);
  expect(driver.generateAssist.mock.calls[1]![0].data).toContain('["wait","第二件","第三件"]');
  await settled();
  await idle();
  await start("第四件");
  await checked(3);
  expect(driver.generateAssist.mock.calls.at(-1)![0].data).toContain('["第四件"]');
  expect(wakes()).toEqual([]);
});
