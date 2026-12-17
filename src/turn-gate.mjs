export class TurnGate {
  constructor({ concurrency = 1, cooldownMs = 0, maxQueue = 3 } = {}) {
    this.concurrency = Math.max(1, Math.floor(Number(concurrency) || 1));
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.maxQueue = Math.max(0, Math.floor(Number(maxQueue) || 0));
    this.queues = new Map();
  }

  queueFor(key) {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = {
        active: 0,
        nextAt: 0,
        waiters: [],
        timer: null,
      };
      this.queues.set(key, queue);
    }
    return queue;
  }

  acquire(key, signal) {
    if (signal?.aborted) return Promise.resolve("abandoned");
    const queue = this.queueFor(key);
    if (
      queue.active < this.concurrency &&
      queue.waiters.length === 0 &&
      Date.now() >= queue.nextAt
    ) {
      queue.active++;
      return Promise.resolve("admitted");
    }
    if (queue.waiters.length >= this.maxQueue) return Promise.resolve("queue-full");

    return new Promise((resolve) => {
      const waiter = {
        resolve,
        canceled: false,
        detach: () => {},
      };
      if (signal) {
        const onAbort = () => {
          if (waiter.canceled) return;
          waiter.canceled = true;
          const index = queue.waiters.indexOf(waiter);
          if (index >= 0) queue.waiters.splice(index, 1);
          waiter.detach();
          this.drain(key, queue);
          resolve("abandoned");
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.detach = () => signal.removeEventListener("abort", onAbort);
      }
      queue.waiters.push(waiter);
      this.drain(key, queue);
    });
  }

  release(key) {
    const queue = this.queues.get(key);
    if (!queue) return;
    queue.active = Math.max(0, queue.active - 1);
    queue.nextAt = Math.max(queue.nextAt, Date.now() + this.cooldownMs);
    this.drain(key, queue);
  }

  defer(key, ms) {
    const queue = this.queueFor(key);
    queue.nextAt = Math.max(queue.nextAt, Date.now() + Math.max(0, Number(ms) || 0));
    this.drain(key, queue);
  }

  drain(key, queue) {
    if (queue.timer || queue.waiters.length === 0 || queue.active >= this.concurrency) {
      return;
    }
    const wait = Math.max(0, queue.nextAt - Date.now());
    if (wait > 0) {
      queue.timer = setTimeout(() => {
        queue.timer = null;
        this.drain(key, queue);
      }, wait);
      queue.timer.unref?.();
      return;
    }

    const waiter = queue.waiters.shift();
    if (!waiter || waiter.canceled) {
      this.drain(key, queue);
      return;
    }
    queue.active++;
    waiter.detach();
    waiter.resolve("admitted");
    this.drain(key, queue);
  }
}
