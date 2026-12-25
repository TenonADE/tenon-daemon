// 原生端可能在同一批 stdout 里结束上一轮并送完整个下一轮。
// 等内核为续写分配轮次 ID 和回调后，再交给普通的轮次处理器。
export class Continuations<T> {
  private readonly queue: { id: string; text: string; frames: T[] }[] = [];
  private ready = Promise.withResolvers<string | undefined>();

  wait() {
    return this.ready.promise;
  }

  start(id: string, text = "") {
    this.queue.push({ id, text, frames: [] });
    this.ready.resolve(text);
  }

  get pending() { return this.queue.at(-1); }

  take(continues?: boolean) {
    const next = continues ? this.queue.shift() : undefined;
    this.ready.resolve(undefined);
    this.ready = Promise.withResolvers<string | undefined>();
    if (this.queue.length) this.ready.resolve(this.queue[0]!.text);
    return next;
  }

  close() {
    this.queue.length = 0;
    this.ready.resolve(undefined);
  }
}
