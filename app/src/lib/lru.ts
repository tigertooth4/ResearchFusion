/** 简单 LRU 缓存：按条数与总成本（字符数）双上限淘汰，用于避免大文档重渲染。 */
export class LruCache<K, V> {
  private map = new Map<K, { value: V; cost: number }>();
  private total = 0;

  constructor(
    private maxEntries: number,
    private maxCost = Infinity,
  ) {}

  get(key: K): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: K, value: V, cost = 1): void {
    if (cost > this.maxCost) return;
    const prev = this.map.get(key);
    if (prev) {
      this.total -= prev.cost;
      this.map.delete(key);
    }
    this.map.set(key, { value, cost });
    this.total += cost;
    while (this.map.size > this.maxEntries || this.total > this.maxCost) {
      const oldest = this.map.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      const entry = this.map.get(oldest)!;
      this.map.delete(oldest);
      this.total -= entry.cost;
    }
  }

  delete(key: K): void {
    const prev = this.map.get(key);
    if (!prev) return;
    this.total -= prev.cost;
    this.map.delete(key);
  }
}
