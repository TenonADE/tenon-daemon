import { clipText } from "@tenonade/protocol";

const limit = 120;

const oneLine = (text: string) => clipText(text.replace(/[\s\p{Cc}]+/gu, " ").trim(), limit);

/** 去掉回复开头常见的 Markdown 标记，只留文字。 */
export function plainMarkdown(text: string) {
  return text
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
