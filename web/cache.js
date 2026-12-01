// Result cache: an LRU bounded by bytes. A Map keeps insertion order, so the
// first key is the least recently used; `get` re-inserts to mark an entry used.

/**
 * @param {number} maxBytes  budget; entries are evicted oldest-first until bytes <= maxBytes.
 *   An entry larger than the whole budget is not stored (and replaces nothing that stays).
 */
export function createCache(maxBytes) {
  const map = new Map();     // key -> {value, bytes}
  let total = 0;
  const drop = (key) => {
    const e = map.get(key);
    if (!e) return;
    map.delete(key);
    total -= e.bytes;
  };
  return {
    get(key) {
      const e = map.get(key);
      if (!e) return undefined;
      map.delete(key); map.set(key, e);
      return e.value;
    },
    set(key, value, bytes) {
      drop(key);                       // a replaced entry never survives, even if the new one is too big
      if (!(bytes <= maxBytes)) return;
      map.set(key, { value, bytes });
      total += bytes;
      for (const k of map.keys()) {
        if (total <= maxBytes) break;
        drop(k);
      }
    },
    delete: drop,
    clear() { map.clear(); total = 0; },
    get bytes() { return total; },
    get size() { return map.size; },
  };
}
