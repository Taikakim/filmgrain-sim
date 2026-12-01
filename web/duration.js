// Plain-English durations for the export estimate and status ("about 40 s",
// "about 7 min"), rounded more coarsely the longer they are. Pure, no DOM.

/**
 * @param {number} ms
 * @returns {string} e.g. "3 s", "40 s", "2 min 30 s", "17 min", "1 h 30 min"
 */
export function formatDuration(ms) {
  const s = Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
  if (s < 9.5) return `${Math.max(1, Math.round(s))} s`;
  if (s < 57.5) return `${Math.round(s / 5) * 5} s`;           // nearest 5 s
  if (s < 595) {                                               // nearest 10 s
    const t = Math.round(s / 10) * 10, m = Math.floor(t / 60), r = t % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
  }
  const mins = Math.round(s / 60);
  if (mins < 90) return `${mins} min`;
  const t = Math.round(mins / 5) * 5, h = Math.floor(t / 60), r = t % 60;   // nearest 5 min
  return r ? `${h} h ${r} min` : `${h} h`;
}
