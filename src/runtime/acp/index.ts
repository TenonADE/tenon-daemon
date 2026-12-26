import { localDriver } from "../discovery.js";
import { createAgyDriver } from "./agy.js";
import { createGrokDriver } from "./grok.js";

export { createAcpDriver } from "./client.js";
export { createAgyDriver, createGrokDriver };

export function localAcpDrivers(path?: string) {
  return [localDriver("agy", createAgyDriver, path), localDriver("grok", createGrokDriver, path)];
}
