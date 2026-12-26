import {
  effectivePeerAccess, remotePermissionError, type DelegationPermissionMode, type PeerAccess, type Runtime,
} from "@tenonade/protocol";
import type { LanAccess } from "../api/lan-access.js";
import { fail, RequestError } from "../core/errors.js";
import type { Inbound } from "../storage/remote.js";

export function requireMode(access: PeerAccess, parent: DelegationPermissionMode,
  mode: DelegationPermissionMode | undefined, unattended: boolean, runtime?: Runtime) {
  if (access === "collaborate" && runtime && runtime.capabilities.permissionModes.length === 1 &&
      runtime.capabilities.permissionModes[0] === "full-access") {
    const name = runtime.harness.charAt(0).toUpperCase() + runtime.harness.slice(1);
    fail("PermissionDenied", `${name} requires full-access. Grant full access to both the machine and the project.`);
  }
  const error = remotePermissionError(access, parent, mode, unattended);
  if (error) throw new RequestError(error);
}

// 受托会话在 B 继续执行时，原入边与实际目标项目的限制都有效。
export function authorizeInbound(lan: LanAccess, inbound: Inbound, projectId: string,
  runtime: Runtime, mode: DelegationPermissionMode, unattended: boolean) {
  const { sourcePeerId, request, delegation } = inbound;
  const original = lan.authorize(sourcePeerId, request, request.projectId);
  let access = effectivePeerAccess(original, delegation.effectiveAccess);
  if (projectId !== request.projectId) {
    access = effectivePeerAccess(access, lan.authorize(sourcePeerId, request, projectId));
  }
  requireMode(access, request.parentContext.authorizedMode ?? request.parentContext.permissionMode, mode, unattended, runtime);
  return access;
}
