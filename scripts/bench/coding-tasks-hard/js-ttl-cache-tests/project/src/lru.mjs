// A Map with a capacity that forgets the least recently used key.
export class LruMap {
  #map = new Map();

  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError(`capacity must be a positive integer, got ${capacity}`);
    this.capacity = capacity;
  }

  get size() {
    return this.#map.size;
  }

  has(key) {
    return this.#map.has(key);
  }

  /** The value, the key made the most recently used; undefined when absent. */
  get(key) {
    if (!this.#map.has(key)) return undefined;
    const value = this.#map.get(key);
    this.#touch(key, value);
    return value;
  }

  /** The value without changing the order. */
  peek(key) {
    return this.#map.get(key);
  }

  /** Store as the most recently used; over capacity, the least recently used goes and is returned as [key, value]. */
  set(key, value) {
    if (this.#map.has(key)) {
      this.#map.set(key, value);
      return undefined;
    }
    this.#map.set(key, value);
    if (this.#map.size > this.capacity) {
      const [oldKey, oldValue] = this.#map.entries().next().value;
      this.#map.delete(oldKey);
      return [oldKey, oldValue];
    }
    return undefined;
  }

  delete(key) {
    return this.#map.delete(key);
  }

  /** Keys, least recently used first. */
  keys() {
    return [...this.#map.keys()];
  }

  #touch(key, value) {
    this.#map.delete(key);
    this.#map.set(key, value);
  }
}
