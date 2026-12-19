// readline 还会在 JSON 字符串中的 U+2028、U+2029 处分行。
export async function* frames(stream) {
  let rest = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  if (rest) throw new Error("Incomplete NDJSON frame");
}
