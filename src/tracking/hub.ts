import type { Redis } from 'ioredis';

type Handler = (message: string) => void;

/** One Redis subscriber connection shared by every open stream in this process. */
export class Hub {
  private handlers = new Map<string, Set<Handler>>();
  constructor(private sub: Redis) {
    sub.on('message', (channel: string, message: string) => {
      for (const h of this.handlers.get(channel) ?? []) h(message);
    });
  }
  async on(channel: string, handler: Handler): Promise<() => void> {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
    if (set.size === 1) {
      // Redis down must not keep the customer waiting: the stream starts now and reads PostgreSQL every few seconds.
      // The subscription itself stays queued and works as soon as Redis is back.
      let timer: NodeJS.Timeout;
      const enough = new Promise<void>((done) => { timer = setTimeout(done, 1000); });
      await Promise.race([this.sub.subscribe(channel).catch(() => {}), enough]).finally(() => clearTimeout(timer));
    }
    return () => {
      set.delete(handler);
      if (set.size === 0 && this.handlers.get(channel) === set) {
        this.handlers.delete(channel);
        void this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }
}
