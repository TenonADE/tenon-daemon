// 独立进程里的 daemon，模型用 FakeRuntime 代替。由 peer-relay.test.ts 启动。
import { startDaemon } from "../src/api/server.js";
import { peerFeatures } from "../src/peers/features.js";
import type { OpenSession } from "../src/runtime/driver.js";
import { FakeRuntime } from "./fake-runtime.js";

// 不支持这两项能力的旧版。
if (process.env.TEST_OLD) Object.assign(peerFeatures, { hostRoutes: false, heartbeat: false });

let held = Promise.withResolvers<void>();
held.resolve();
let opening = 0;
class Driver extends FakeRuntime {
  override async startSession(input: OpenSession) {
    opening++;
    await held.promise;
    opening--;
    return super.startSession(input);
  }
}
const driver = new Driver();
const daemon = await startDaemon({ drivers: [driver] });
process.on("message", message => {
  if (message === "hold") held = Promise.withResolvers();
  if (message === "release") held.resolve();
  process.send!({ opening, turns: driver.turns.map(turn => turn.text) });
});
process.once("SIGTERM", () => void daemon.close().then(() => process.exit()));
process.send!("ready");
