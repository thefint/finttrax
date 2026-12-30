// Copies one day's log to Google Sheets, keeping the Apps Script link out of the public code.
// POST /api/sheets  (header x-sync-key: <SYNC_KEY>)  body {date, weight, calories, ...}
// Env: SYNC_KEY, SHEETS_URL (the Apps Script web app link, https://script.google.com/macros/s/.../exec)
import { timingSafeEqual } from "node:crypto";

const FIELDS = ["date", "weight", "calories", "protein", "carbs", "fat", "steps", "sleep", "training", "lifts"];

function keyOk(given) {
  const a = Buffer.from(String(given || "")), b = Buffer.from(process.env.SYNC_KEY || "");
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  if (!keyOk(req.headers["x-sync-key"])) return res.status(401).json({ error: "Wrong sync key." });
  const url = process.env.SHEETS_URL || "";
  if (!url.startsWith("https://script.google.com/")) return res.status(503).json({ error: "SHEETS_URL isn't set in Vercel." });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return res.status(400).json({ error: "Missing date." });
    const row = Object.fromEntries(FIELDS.map(f => [f, body[f] ?? ""]));
    // text/plain is what the browser used to send, so the script reads it exactly as before.
    const out = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(row) });
    if (!out.ok) return res.status(502).json({ error: `Google Sheets returned an error (${out.status}).` });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Sheets copy failed:", err.name);
    return res.status(502).json({ error: "Couldn't copy to Google Sheets." });
  }
}
