import { expect } from "vitest";
import { FakeRuntime } from "../fake-runtime.js";
import { runtimeContract, type Scenario } from "./adapter-contract.js";

const prompts = {
  multi: ["one", "two"], interrupt: ["wait"], crash: ["crash"], resume: ["first", "next"],
  approval: ["approve"], question: ["ask"], steer: ["wait", "more"],
} as const satisfies Record<Scenario, readonly [string, ...string[]]>;

runtimeContract("fake", scenario => {
  const driver = new FakeRuntime();
  return {
    driver, prompts: prompts[scenario],
    whenRunning: () => driver.ready.promise,
    crash: () => { expect(driver.child?.kill("SIGKILL")).toBe(true); },
    verifyReply: reply => { expect(driver.replies).toEqual([reply]); },
  };
});
