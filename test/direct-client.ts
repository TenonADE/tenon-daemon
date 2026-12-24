import { setTimeout as delay } from "node:timers/promises";
import { onTestFinished } from "vitest";
import { DirectSocket } from "../src/api/direct.js";

/** 用 node-datachannel 扮演手机。加载放在函数里，好检查 daemon 自己什么时候加载。 */
export async function createOffer() {
  const { PeerConnection } = await import("node-datachannel");
  const connection = new PeerConnection("phone", { iceServers: [] });
  let socket: DirectSocket | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    connection.close();
    socket?.emit("close");
  }
  onTestFinished(close);
  const channel = connection.createDataChannel("tenon");
  const opened = new Promise<DirectSocket>(resolve => channel.onOpen(() => resolve(socket = new DirectSocket(channel, close))));
  channel.onClosed(close);
  while (connection.gatheringState() !== "complete") await delay(5);
  const accept = (answer: string) => {
    connection.setRemoteDescription(answer, "answer");
    return opened;
  };
  return { offer: connection.localDescription()!.sdp, accept, close };
}
