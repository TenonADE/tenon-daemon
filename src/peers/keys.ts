import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPair, publicKeyOf } from "@tenonade/protocol/connection";

export function keyId(secretKey: Uint8Array) {
  return Buffer.from(publicKeyOf(secretKey)).toString("base64url");
}

export function readPrivate(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new Error(`Unsafe file: ${file}`);
  chmodSync(file, 0o600);
  return readFileSync(file);
}

export function loadKey(file: string) {
  const saved = readPrivate(file);
  if (saved) {
    if (saved.length !== 32) throw new Error("Invalid private key");
    return saved;
  }
  const { secretKey } = generateKeyPair();
  writeFileSync(file, secretKey, { mode: 0o600, flag: "wx" });
  return secretKey;
}
