import { cleanup } from "node-datachannel";

export { PeerConnection } from "node-datachannel";

// 协商时才加载本模块。Electron 更新用 app.exit()，会跳过 before-quit。
// 退出时同步释放所有通道（含还在拨号的），避免 Node 析构原生回调时自锁。
process.once("exit", () => {
  try { cleanup(); }
  catch { console.error("WebRTC cleanup failed"); }
});
