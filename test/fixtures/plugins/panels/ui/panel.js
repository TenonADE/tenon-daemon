import { words } from "./words.js";

const panel = window.tenonPanel;
const $ = id => document.getElementById(id);
let count = 0;
// 测试用它放慢处理速度，检查背压。
window.pause = 0;

function translate({ locale }) {
  $("send").textContent = words[locale].send;
  $("text").placeholder = words[locale].hint;
}
translate(panel.environment);
panel.onEnvironment(translate);

panel.onMessage(async payload => {
  if (window.pause) await new Promise(done => setTimeout(done, window.pause));
  $("count").textContent = String(++count);
  if (payload.text) $("log").textContent += payload.text + "\n";
});
panel.onOpen(target => { $("log").textContent += target.type + " " + (target.path ?? target.url) + "\n"; });

const { context, state } = await panel.ready;
$("cwd").textContent = context.cwd;
if (state) $("log").textContent = state.log;

$("form").addEventListener("submit", event => event.preventDefault());
$("send").addEventListener("click", async () => {
  const text = $("text").value;
  $("text").value = "";
  if (/^https?:/.test(text)) return panel.open({ type: "url", url: text });
  await panel.send({ text });
  panel.update({ title: text, badge: "1", confirmClose: text === "busy", state: { log: text + "\n" } });
});
