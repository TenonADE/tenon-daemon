import type { Message, PeerFeatures, SessionItem, Turn, UserMessageItem } from "@tenonade/protocol";

// 只改发给这条连接的副本，保留原始事件供新端回放。
export function resourceHistory(frame: Message, features: PeerFeatures): Message {
  function filter<T extends Turn | UserMessageItem>(value: T): T {
    const { resourceReferences: refs } = value;
    if (!refs) return value;
    const kept = refs.filter(ref => ref.pluginId !== "workbench" ||
      (ref.kind === "artifact" ? features.artifacts : features.workbench));
    if (kept.length === refs.length) return value;
    const title = refs.find(ref => ref.start)?.title;
    const copy = { ...value };
    if (!features.workbench && !copy.text && title) copy.text = title;
    if (kept.length) copy.resourceReferences = [kept[0]!, ...kept.slice(1)];
    else delete copy.resourceReferences;
    return copy;
  }
  const item = (value: SessionItem) => value.type === "userMessage" ? filter(value) : value;
  if (frame.type === "Response") {
    const { result } = frame;
    if (result.type === "Turn") return { ...frame, result: filter(result) };
    if (result.type === "Snapshot") return { ...frame, result: { ...result,
      items: result.items.map(item), outsideItems: result.outsideItems?.map(item),
      entities: result.entities.map(entity => entity.type === "Turn" ? filter(entity) : entity),
    } };
  }
  if (frame.type === "StreamData") {
    const { event } = frame;
    if (event.type === "TurnStarted") return { ...frame, event: { ...event, turn: filter(event.turn) } };
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") return { ...frame, event: { ...event, item: item(event.item) } };
  }
  return frame;
}
