import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { device, paths, setLan, writePrivateJson } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

export async function remotePair() {
  const targetHome = tempHome();
  const target = paths(targetHome);
  const deviceId = device.id;
  async function source() {
    device.id = "source";
    try {
      const a = await launch();
      const identity = await a.client.request({ type: "GetPeerIdentity" });
      return { ...a, identity };
    } finally {
      device.id = deviceId;
    }
  }
  const a = await source();
  const repo = join(targetHome, "repo");
  git(a.home, "init", "-b", "main");
  git(a.home, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "test");
  const head = git(a.home, "rev-parse", "HEAD");
  git(targetHome, "clone", "--no-local", a.home, repo);
  git(a.home, "remote", "add", "origin", "git@host.test:team/demo.git");
  git(repo, "remote", "set-url", "origin", "https://host.test/team/demo");
  writePrivateJson(target.config, { projects: [{ id: "match", path: repo }, { id: "other", path: targetHome }] });
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  probe.close();
  await once(probe, "close");
  setLan(target.config, true, address.port);
  const driver = new FakeRuntime();
  const daemon = await startDaemon({ home: targetHome, drivers: [driver] });
  onTestFinished(() => daemon.close());
  const b = await Client.connect(target.socket);
  onTestFinished(() => b.close());
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const invitation = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + address.port] });
  const { id: sessionId } = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id,
    projectId: "work", config: { permissionMode: "auto" } });
  const runtimeId = (await b.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  const { peerId } = await b.request({ type: "GetPeerIdentity" });
  const online = () => vi.waitFor(() => expect(a.daemon.peers.status(peerId)?.state).toBe("online"), { timeout: 4000 });
  return { a, b, targetHome, driver, invitation, deviceId, peerId, head, sessionId, runtimeId, online };
}
