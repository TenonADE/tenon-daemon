import type { SessionItem } from "@tenonade/protocol";
import { expect, it } from "vitest";
import { sessionEntries, sessionPage } from "../src/mcp/read-session.js";

const message = (turn: number, type: "userMessage" | "agentMessage", text: string): SessionItem =>
  ({ type, id: type + turn, turnId: "t" + turn, status: "completed", text });
const history = (count: number) => Array.from({ length: count }, (_, i) =>
  [message(i, "userMessage", "ask " + i), message(i, "agentMessage", "reply " + i)]).flat();
const texts = (page: { items: object[] }) => page.items.map(item => (item as { text: string }).text);

it("默认只给最近五轮，用游标向前读完且不重不漏", () => {
  const entries = sessionEntries(history(12));
  const first = sessionPage(entries);
  expect(texts(first)).toHaveLength(10);
  expect(texts(first)[0]).toBe("ask 7");
  expect(first).toMatchObject({ note: expect.stringMatching(/nextCursor.*query/) });
  const all = texts(first);
  let { nextCursor } = first;
  while (nextCursor) {
    const page = sessionPage(entries, nextCursor);
    all.unshift(...texts(page));
    ({ nextCursor } = page);
  }
  expect(all).toEqual(history(12).map(item => "text" in item && item.text));
  expect(sessionPage(sessionEntries(history(2)))).not.toHaveProperty("nextCursor");
  expect(sessionPage([])).toEqual({ items: [] });
});

it("超长正文分段读完，拼回原文", () => {
  const text = "🦊中".repeat(30_000);
  const entries = sessionEntries([message(0, "agentMessage", text)]);
  let joined = "", cursor: string | undefined;
  do {
    const page = sessionPage(entries, cursor);
    expect(texts(page)[0]!.length).toBeLessThanOrEqual(24_001);
    expect(texts(page)[0]!.isWellFormed()).toBe(true);
    joined = texts(page)[0]! + joined;
    cursor = page.nextCursor;
  } while (cursor);
  expect(joined).toBe(text);
});

it("关键词查找不分大小写，只给片段和可续读的游标。无效游标报错", () => {
  const items = history(40);
  items[1] = message(0, "agentMessage", "x".repeat(5000) + " Needle " + "y".repeat(5000));
  const entries = sessionEntries(items);
  const found = sessionPage(entries, undefined, "nEEdle") as { items: { excerpt: string; cursor: string }[] };
  expect(found.items).toHaveLength(1);
  expect(found.items[0]!.excerpt).toContain("Needle");
  expect(found.items[0]!.excerpt.length).toBeLessThan(400);
  expect(texts(sessionPage(entries, found.items[0]!.cursor)).at(-1)).toContain("Needle");
  const many = sessionPage(entries, undefined, "reply");
  expect(many.items).toHaveLength(20);
  expect(sessionPage(entries, many.nextCursor, "reply").items).toHaveLength(19);
  expect(() => sessionPage(entries, "missing:3")).toThrow("Invalid or expired cursor");
});
