// Per-day merge used for cloud save; mirrors mergeData in api/data.js.
// Newest stamp wins per day; days with no stamp on either side are combined.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function mergeData(a, b) {
  const entries = {}, stamps = {};
  const dates = new Set([...Object.keys(a.entries || {}), ...Object.keys(b.entries || {})]);
  for (const d of dates) {
    if (!DATE_RE.test(d)) continue;
    const ea = a.entries?.[d], eb = b.entries?.[d];
    const sa = Number(a.stamps?.[d]) || 0, sb = Number(b.stamps?.[d]) || 0;
    if (eb === undefined || (ea !== undefined && sa > sb)) { entries[d] = ea; stamps[d] = sa; }
    else if (ea === undefined || sb > sa) { entries[d] = eb; stamps[d] = sb; }
    else { entries[d] = { ...ea, ...eb }; stamps[d] = sa; }
    if (!stamps[d]) delete stamps[d];
  }
  return { entries, stamps };
}
