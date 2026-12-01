interface Waiter { key: string; limit: number; signal: AbortSignal; grant: (release: () => void) => void }
export class Slots {
  private waiting: Waiter[] = [];
  private readonly counts = new Map<string, number>();
  private active = 0;
  constructor(private readonly capacity: number) {}
  async take(key: string, limit: number, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<() => void>((resolve, reject) => {
      const cancel = () => {
        this.waiting = this.waiting.filter(entry => entry !== waiter);
        reject(signal.reason);
      };
      const waiter: Waiter = { key, limit, signal, grant: release => {
        signal.removeEventListener('abort', cancel);
        resolve(release);
      } };
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.push(waiter);
      this.dispatch();
    });
  }
  private dispatch() {
    while (this.active < this.capacity) {
      const index = this.waiting.findIndex(entry => !entry.signal.aborted && (this.counts.get(entry.key) ?? 0) < entry.limit);
      if (index === -1) return;
      const [entry] = this.waiting.splice(index, 1);
      this.active++;
      this.counts.set(entry.key, (this.counts.get(entry.key) ?? 0) + 1);
      entry.grant(() => {
        this.active--;
        const count = (this.counts.get(entry.key) ?? 1) - 1;
        if (count) this.counts.set(entry.key, count);
        else this.counts.delete(entry.key);
        this.dispatch();
      });
    }
  }
}
