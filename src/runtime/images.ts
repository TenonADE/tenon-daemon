import { readFileSync } from "node:fs";
import type { RuntimeImage } from "./driver.js";

export function encodeImages(images: RuntimeImage[] = []) {
  return images.map(({ path, mimeType }) => ({ mimeType, data: readFileSync(path).toString("base64") }));
}
