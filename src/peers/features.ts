import { supportsRemoteDelegation, type Command, type PeerFeatures } from "@tenonade/protocol";
import { fail } from "../core/errors.js";

export const peerFeatures: Required<PeerFeatures> = {
  peerBinding: true, remoteDelegation: true, delegationSync: true, remoteAttention: true,
};

export function remoteIntent(command: Command, deviceId?: string) {
  return command.type === "Delegate" && (command.targetPeerId !== undefined || command.base !== undefined ||
    command.fetch !== undefined || (command.targetDeviceId !== undefined && command.targetDeviceId !== deviceId));
}

export function peerCommand(command: Command) {
  switch (command.type) {
    case "ResolveDelegationTarget": case "AcceptRemoteDelegation": case "WatchRemoteDelegation":
    case "GetRemoteDelegation": case "AckRemoteReceipt": case "CancelRemoteDelegation":
    case "GetRemoteDelegationTree": return true;
    default: return false;
  }
}

export function requireFeatures(command: Command, features: PeerFeatures, deviceId?: string) {
  switch (command.type) {
    case "GetPeerIdentity": case "PairPeer": case "RegisterPeerTarget": case "ListPeers":
    case "SetPeerEnabled": case "GetPeerGrant": case "SetPeerGrant": case "ForgetPeer": case "BindDelegationPeer":
      if (!features.peerBinding) fail("PeerUnsupported", "请升级 daemon 以支持配对关联");
      return;
  }
  if ((peerCommand(command) || command.type === "ListDelegationTargets" || remoteIntent(command, deviceId)) &&
      !supportsRemoteDelegation(features)) fail("PeerUnsupported", "请升级 daemon 以支持跨机委派");
}
