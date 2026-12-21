import { onTestFinished, vi } from "vitest";
import { program } from "../src/cli/commands.js";

export function useCli(home: string) {
  vi.stubEnv("TENON_HOME", home);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => {
    vi.unstubAllEnvs();
    log.mockRestore();
  });
  return async (...args: string[]) => {
    log.mockClear();
    await program().parseAsync(args, { from: "user" });
    return JSON.parse(log.mock.calls[0]![0]);
  };
}
