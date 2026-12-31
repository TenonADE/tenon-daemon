import type { Message, PeerFeatures, SessionItem, TodoSummary, Turn, UserMessageItem } from "@tenonade/protocol";

// 只改发给这条连接的副本，保留原始事件供新端回放。
export function resourceHistory(frame: Message, features: PeerFeatures, deviceId: string): Message {
  const hidden = (id?: string) => (!features.unifiedWorkbench || !features.resourceAccess) && id !== undefined && id !== deviceId;
  function filter<T extends Turn | UserMessageItem>(value: T): T {
    const { resourceReferences: refs } = value;
    if (!refs) return value;
    const kept = refs.filter(ref => (!ref.source || features.resourceAccess) &&
      (ref.pluginId !== "workbench" || features.unifiedWorkbench));
    if (kept.length === refs.length) return value;
    const start = refs.find(ref => ref.start);
    const copy = { ...value };
    if (!copy.text && start && !kept.includes(start)) copy.text = start.title;
    if (kept.length) copy.resourceReferences = [kept[0]!, ...kept.slice(1)];
    else delete copy.resourceReferences;
    return copy;
  }
  function todo(value: TodoSummary) {
    if (!hidden(value.artifact?.deviceId)) return value;
    const { artifact: _artifact, ...rest } = value;
    return rest;
  }
  function item(value: SessionItem): SessionItem | undefined {
    if (value.type === "userMessage") return filter(value);
    if (value.type === "artifact" && hidden(value.deviceId) ||
        value.type === "todoCompleted" && hidden(value.todo.deviceId)) return;
    if (value.type === "todosCreated") {
      const [first, ...rest] = value.todos.filter(card => !hidden(card.deviceId));
      if (!first) return;
      return { ...value, todos: [first, ...rest] };
    }
    return value;
  }
  if (frame.type === "TodoUpdated" && frame.todo) return { ...frame, todo: todo(frame.todo) };
  if (frame.type === "Response") {
    const { result } = frame;
    if (result.type === "TodoResult") return { ...frame, result: { ...result, todo: todo(result.todo) } };
    if (result.type === "TodoList") return { ...frame, result: { ...result, todos: result.todos.map(todo) } };
    if (result.type === "Turn") return { ...frame, result: filter(result) };
    if (result.type === "Snapshot") return { ...frame, result: { ...result,
      items: result.items.flatMap(i => item(i) ?? []), outsideItems: result.outsideItems?.flatMap(i => item(i) ?? []),
      entities: result.entities.map(entity => entity.type === "Turn" ? filter(entity) : entity),
    } };
  }
  if (frame.type === "StreamData") {
    const { event } = frame;
    if (event.type === "TurnStarted") return { ...frame, event: { ...event, turn: filter(event.turn) } };
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") {
      const visible = item(event.item);
      return { ...frame, event: visible ? { ...event, item: visible } :
        { type: "unknown-event", sessionId: event.sessionId, seq: event.seq, originalType: event.type } };
    }
  }
  return frame;
}
