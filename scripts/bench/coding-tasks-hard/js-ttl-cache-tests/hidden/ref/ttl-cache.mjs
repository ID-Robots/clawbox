// A cache with a capacity and a time to live, on top of LruMap.
import { LruMap } from "./lru.mjs";

const checkTtl = (ttlMs) => {
  if (!(typeof ttlMs === "number" && ttlMs > 0)) throw new RangeError(`ttlMs must be a number above 0, got ${ttlMs}`);
};

export class TtlCache {
  #lru;
  #ttlMs;
  #now;

  constructor({ capacity, ttlMs, now = Date.now } = {}) {
    checkTtl(ttlMs);
    this.#lru = new LruMap(capacity);
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  #expired(entry) {
    return this.#now() >= entry.expiresAt;
  }

  get size() {
    return this.keys().length;
  }

  keys() {
    return this.#lru.keys().filter((k) => !this.#expired(this.#lru.peek(k)));
  }

  has(key) {
    const entry = this.#lru.peek(key);
    return entry !== undefined && !this.#expired(entry);
  }

  peek(key) {
    const entry = this.#lru.peek(key);
    return entry !== undefined && !this.#expired(entry) ? entry.value : undefined;
  }

  get(key) {
    const entry = this.#lru.peek(key);
    if (entry === undefined) return undefined;
    if (this.#expired(entry)) {
      this.#lru.delete(key);
      return undefined;
    }
    return this.#lru.get(key).value;
  }

  set(key, value, { ttlMs = this.#ttlMs } = {}) {
    checkTtl(ttlMs);
    if (!this.#lru.has(key) && this.#lru.size >= this.#lru.capacity) this.prune();
    this.#lru.set(key, { value, expiresAt: this.#now() + ttlMs });
    return this;
  }

  delete(key) {
    const live = this.has(key);
    this.#lru.delete(key);
    return live;
  }

  /** Drop every expired entry; how many went. */
  prune() {
    let dropped = 0;
    for (const key of this.#lru.keys()) {
      if (this.#expired(this.#lru.peek(key))) {
        this.#lru.delete(key);
        dropped++;
      }
    }
    return dropped;
  }
}
