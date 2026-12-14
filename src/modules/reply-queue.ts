// Per-conversation admission, separate from message ingestion and history anchors.
export const GROUP_REPLY_CONCURRENCY = 3;
export const GROUP_REPLY_TIMEOUT_MS = 4 * 60_000;

export class ReplyDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly dueAt: number;
  constructor(dueAt: number) { this.dueAt = dueAt; }
  expire(): void { this.controller.abort(new Error('群聊回复已超过时限')); }
  expired(): boolean {
    if (!this.signal.aborted && Date.now() >= this.dueAt) this.expire();
    return this.signal.aborted;
  }
  check(): void { this.expired(); this.signal.throwIfAborted(); }
  /** End the wait even if a dependency ignores cancellation. A request already sent is not undone. */
  async wait<T>(start: () => Promise<T>): Promise<T> {
    this.check();
    const abort = () => this.signal.reason;
    let listener: () => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      listener = () => reject(abort());
      this.signal.addEventListener('abort', listener, { once: true });
    });
    try {
      const result = await Promise.race([start(), stopped]);
      this.check();
      return result;
    } finally { this.signal.removeEventListener('abort', listener); }
  }
}

interface Entry {
  exclusive: boolean;
  start: () => void;
}
interface Lane {
  running: number;
  exclusive: boolean;
  waiting: Set<Entry>;
}

export class ReplyQueue {
  private lanes = new Map<string, Lane>();
  has(key: string): boolean { return this.lanes.has(key); }

  enqueue(key: string, run: () => Promise<void>, options: {
    exclusive: boolean; deadline?: ReplyDeadline; onExpired: () => void;
  }): Promise<void> {
    const { exclusive, deadline, onExpired } = options;
    let existing = this.lanes.get(key);
    if (!existing) this.lanes.set(key, existing = { running: 0, exclusive: false, waiting: new Set() });
    const lane = existing;
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timer);
        lane.running--;
        if (exclusive) lane.exclusive = false;
        this.pump(key, lane);
      };
      const entry: Entry = { exclusive, start: () => {
        void Promise.resolve().then(() => {
          if (deadline?.expired()) return onExpired();
          return run();
        }).then(
          () => { finish(); resolve(); },
          err => { finish(); reject(err); },
        );
      } };
      lane.waiting.add(entry);
      if (deadline) {
        timer = setTimeout(() => {
          deadline.expire();
          if (lane.waiting.delete(entry)) {
            try { onExpired(); resolve(); } catch (err) { reject(err); }
            this.pump(key, lane);
          }
        }, Math.max(0, deadline.dueAt - Date.now()));
        timer.unref?.();
      }
      this.pump(key, lane);
    });
  }

  private pump(key: string, lane: Lane): void {
    while (!lane.exclusive && lane.running < GROUP_REPLY_CONCURRENCY && lane.waiting.size) {
      const entry = lane.waiting.values().next().value!;
      if (entry.exclusive && lane.running > 0) break;
      lane.waiting.delete(entry);
      lane.running++;
      lane.exclusive = entry.exclusive;
      entry.start();
    }
    if (!lane.running && !lane.waiting.size) this.lanes.delete(key);
  }
}
