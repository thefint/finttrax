// Cloud save for Fintrack: keeps every day's log in Upstash Redis so it survives
// cleared browsers and works across devices.
//
// POST /api/data   (header x-sync-key: <SYNC_KEY>)
//   body {entries: {date: {...}}, stamps: {date: ms}}
//   -> merges with what's stored (newest stamp wins per day), saves, returns {entries, stamps}
// GET  /api/data   -> {entries, stamps}
//
// Env (added automatically when you connect Upstash Redis to the project in Vercel):
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
import { timingSafeEqual } from "node:crypto";

const KEY = "fintrack:data";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function keyOk(given) {
  const expected = process.env.SYNC_KEY || "";
  const a = Buffer.from(String(given || "")), b = Buffer.from(expected);
  return expected && a.length === b.length && timingSafeEqual(a, b);
}

async function redis(command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    const err = new Error("Cloud save isn't set up yet: connect Upstash Redis to this project in Vercel.");
    err.status = 503;
    throw err;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = new Error("The cloud database returned an error.");
    err.status = 502;
    throw err;
  }
  return data.result;
}

// Newest stamp wins per day. Days with no stamp on either side are combined, keeping both sides' fields.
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

function clean(body) {
  const entries = body && typeof body.entries === "object" && !Array.isArray(body.entries) ? body.entries : {};
  const stamps = body && typeof body.stamps === "object" && !Array.isArray(body.stamps) ? body.stamps : {};
  return { entries, stamps };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!keyOk(req.headers["x-sync-key"])) return res.status(401).json({ error: "Wrong sync key." });

  try {
    const stored = clean(JSON.parse((await redis(["GET", KEY])) || "{}"));
    if (req.method === "GET") return res.status(200).json(stored);
    if (req.method !== "POST") return res.status(405).end();

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(body);
    const merged = mergeData(stored, clean(body));
    await redis(["SET", KEY, JSON.stringify(merged)]);
    return res.status(200).json(merged);
  } catch (err) {
    if (err instanceof SyntaxError) return res.status(400).json({ error: "Couldn't read the data sent." });
    return res.status(err.status || 500).json({ error: err.status ? err.message : "Cloud save failed unexpectedly." });
  }
}
