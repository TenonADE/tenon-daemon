import { localDriver } from "../discovery.js";
import { createAgyDriver } from "./agy.js";
import { createCursorDriver } from "./cursor.js";
import { createGrokDriver } from "./grok.js";

export { createAcpDriver } from "./client.js";
export { createAgyDriver, createCursorDriver, createGrokDriver };

export function localAcpDrivers(path?: string) {
  return [
    localDriver("agy", createAgyDriver, path),
    localDriver("grok", createGrokDriver, path),
    localDriver("cursor-agent", createCursorDriver, path),
  ];
}
