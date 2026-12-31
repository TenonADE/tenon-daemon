import { clipText } from "@tenonade/protocol";

const limit = 120;

const oneLine = (text: string) => clipText(text.replace(/[\s\p{Cc}]+/gu, " ").trim(), limit);

/** 去掉回复开头常见的 Markdown 标记，只留文字。 */
export function plainMarkdown(text: string) {
  // 活动和笔记摘要可能截在围栏中间，只保留标题或种类。
  return text
    .replace(/^[ \t>]*(\x60{3,}|~{3,})[ \t]*ui[ \t]+(stats|chart|usage|compare)[ \t]*\r?$([\s\S]*?)(?:^[ \t>]*\1[\x60~]*[ \t]*\r?$|(?![\s\S]))/gm,
      (_, _marker, kind, body: string) => /^[ \t>]*title[ \t]*:[ \t]*(.*)$/m.exec(body)?.[1]?.trim() || kind)
    .replace(/^\s*(?:```|~~~).*$/gm, "")
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, "")
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?)+/gm, "")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\*\*|~~|`/g, "")
    .replace(/(?<![\w*])\*(?=\S)([^*\n]+)\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=\S)([^_\n]+)_(?!\w)/g, "$1");
}

/** 总管那一行的短文字。只看开头，很长的回复不必全部处理。 */
export function activityText(text: string, markdown: boolean) {
  const start = text.slice(0, 4000);
  return oneLine(markdown ? plainMarkdown(start) : start);
}
