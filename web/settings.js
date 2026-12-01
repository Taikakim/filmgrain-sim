// Render settings as plain data: the snapshot that keys the result cache and that
// the previous-settings swap compares and describes. Pure functions, no DOM.

/** Every input of a render besides the image and the region, in display order. */
export const SETTING_KEYS = ["stock", "eref", "stops", "steps", "gain", "seed", "umpp", "agit"];

/** Names used by describeDiff, as in the settings rail (lower case for use mid-sentence). */
export const SETTING_LABELS = {
  stock: "film", eref: "exposure reference", stops: "exposure shift", steps: "quality",
  gain: "grain strength", seed: "seed", umpp: "pixel size", agit: "agitation",
};

// undefined and null are the same "not set" value (umpp/agit before a stock is loaded).
const val = (s, k) => s[k] ?? null;

/** Settings of `state`: exactly SETTING_KEYS, `stock` is the stock id (null before stocks load). */
export function snapshot(state) {
  const s = {};
  for (const k of SETTING_KEYS) s[k] = k === "stock" ? state.stock?.id ?? null : val(state, k);
  return s;
}

/** Stable key of one render: image, region and every setting (extra fields of `s` are ignored). */
export function cacheKey(imageKey, region, s) {
  return JSON.stringify([imageKey, Array.from(region), ...SETTING_KEYS.map((k) => val(s, k))]);
}

/** True when both snapshots have the same value for every SETTING_KEYS field. */
export function sameSettings(a, b) {
  if (!a || !b) return false;
  return SETTING_KEYS.every((k) => val(a, k) === val(b, k));
}

/**
 * What differs between two snapshots, e.g. "grain strength 1.15 (now 1.3)", comma-joined in
 * SETTING_KEYS order ("" when nothing differs). `labels[key]` names a setting (falls back to the
 * key); stock values are shown through `labels[stockId]` (the stock's label, falling back to the id).
 */
export function describeDiff(prev, cur, labels) {
  const show = (k, v) => String(k === "stock" ? labels[v] ?? v : v);
  const parts = [];
  for (const k of SETTING_KEYS) {
    const p = val(prev, k), c = val(cur, k);
    if (p !== c) parts.push(`${labels[k] ?? k} ${show(k, p)} (now ${show(k, c)})`);
  }
  return parts.join(", ");
}
