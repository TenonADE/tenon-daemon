import { remotePermissionError, type DelegationPermissionMode } from "@tenonade/protocol";
import type { LanAccess } from "../api/lan-access.js";
import { RequestError } from "../core/errors.js";
import type { Inbound } from "../storage/remote.js";

export function requireMode(parent: DelegationPermissionMode, mode?: DelegationPermissionMode) {
  const error = remotePermissionError(parent, mode);
  if (error) throw new RequestError(error);
}

/** 受托会话在 B 继续执行时，来源须仍被允许，档位也不能超过发起时的上限。 */
export function authorizeInbound(lan: LanAccess, { sourcePeerId, request }: Inbound, mode: DelegationPermissionMode) {
  lan.authorize(sourcePeerId, request);
  requireMode(request.parentContext.authorizedMode ?? request.parentContext.permissionMode, mode);
}
