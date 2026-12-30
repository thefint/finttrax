// Google Health sync for Fintrack (personal use). Reads whatever is in your Google Health
// account, including data other apps (such as Garmin Connect) share through Health Connect.
//
// GET /api/google-health?action=start              (header x-sync-key) -> {url} to send the browser to
// GET /api/google-health?code=...&state=...        Google sends the browser back here; saves the sign-in
// GET /api/google-health?dates=YYYY-MM-DD,...[&activitiesFrom=YYYY-MM-DD]   (header x-sync-key)
//   -> same shape as /api/garmin: {days, activities, activitiesFrom, activitiesTo}
//
// Env: SYNC_KEY, the Upstash Redis variables used by api/data.js, and
//   GOOGLE_HEALTH_CLIENT_ID, GOOGLE_HEALTH_CLIENT_SECRET   from a Google Cloud "Web application" OAuth client
//   whose authorised redirect URI is https://<your site>/api/google-health
import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_KEY = "fintrack:google-health";
const API = "https://health.googleapis.com/v4/users/me/dataTypes";
const SCOPES = ["activity_and_fitness", "sleep", "health_metrics_and_measurements"]
  .map(s => `https://www.googleapis.com/auth/googlehealth.${s}.readonly`).join(" ");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
const STATE_MS = 10 * 60 * 1000;
const MAX_DAYS = 7, MAX_ACTIVITY_DAYS = 14, MAX_PAGES = 5;

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

function same(given, expected) {
  const a = Buffer.from(String(given || "")), b = Buffer.from(expected || "");
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

const sign = ts => createHmac("sha256", process.env.SYNC_KEY || "").update(`google-health:${ts}`).digest("hex");
const makeState = () => { const ts = String(Date.now()); return `${ts}.${sign(ts)}`; };
function stateOk(state) {
  const [ts, mac] = String(state || "").split(".");
  const age = Date.now() - Number(ts);
  return !!process.env.SYNC_KEY && age >= 0 && age < STATE_MS && same(mac, sign(ts));
}

async function redis(command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw fail(503, "Connect Upstash Redis to this project in Vercel first.");
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw fail(502, "The cloud database returned an error.");
  return data.result;
}

function client() {
  const id = process.env.GOOGLE_HEALTH_CLIENT_ID, secret = process.env.GOOGLE_HEALTH_CLIENT_SECRET;
  if (!id || !secret) throw fail(503, "Google Health isn't set up yet: add GOOGLE_HEALTH_CLIENT_ID and GOOGLE_HEALTH_CLIENT_SECRET in Vercel.");
  return { id, secret };
}

const redirectUri = req => `https://${req.headers.host}/api/google-health`;

async function tokenRequest(params) {
  const { id, secret } = client();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.access_token) return data;
  if (data.error === "invalid_grant") throw fail(409, "Google Health sign-in has expired. Connect it again.", "connect");
  throw fail(502, "Google refused the sign-in. Check the client ID and secret in Vercel.");
}

async function accessToken() {
  client();
  const refresh = await redis(["GET", TOKEN_KEY]);
  if (!refresh) throw fail(409, "Google Health isn't connected yet.", "connect");
  return (await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh })).access_token;
}

async function google(token, path, body) {
  const res = await fetch(`${API}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.ok) return res.json();
  if (res.status === 401) throw fail(409, "Google Health sign-in has expired. Connect it again.", "connect");
  if (res.status === 403) throw fail(502, "Google Health refused access. Check the API is enabled and every permission was ticked.");
  if (res.status === 429) throw fail(429, "Google Health is rate-limiting requests. Try again later.");
  throw fail(502, `Google Health returned an error (${res.status}).`);
}

// Reconciled = Google has already merged overlapping sources, so nothing is counted twice.
async function points(token, type, filter) {
  const out = [];
  let pageToken = "";
  for (let i = 0; i < MAX_PAGES; i++) {
    const q = new URLSearchParams({ filter, ...(pageToken ? { pageToken } : {}) });
    const page = await google(token, `${type}/dataPoints:reconcile?${q}`);
    out.push(...(page.dataPoints || []));
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

const pad = n => String(n).padStart(2, "0");
const dateKey = d => d?.year ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : null;
const addDay = key => new Date(Date.parse(key) + DAY_MS).toISOString().slice(0, 10);
const civil = key => { const [year, month, day] = key.split("-").map(Number); return { date: { year, month, day } }; };
const n = v => v == null || !Number.isFinite(Number(v)) ? null : Number(v); // int64 fields arrive as strings
const secs = d => n(String(d || "").replace(/s$/, "") || null);

// Google's exercise names -> the Garmin-style names the app already knows how to label.
const TYPES = {
  outdoor_bike: "cycling", biking: "cycling", mountain_bike: "mountain_biking", stationary_bike: "indoor_cycling",
  treadmill: "treadmill_running", track_run: "track_running", trail_run: "trail_running",
  rowing_machine: "indoor_rowing", swimming_pool: "lap_swimming", swimming_open_water: "open_water_swimming",
  weights: "strength_training", weightlifting: "strength_training", free_weights: "strength_training",
};

export function toActivity(x) {
  const m = x.metricsSummary || {}, iv = x.interval || {}, t = iv.civilStartTime?.time || {};
  const elapsed = (Date.parse(iv.endTime) - Date.parse(iv.startTime)) / 1000;
  const dur = secs(x.activeDuration) || (elapsed > 0 ? elapsed : null);
  const mm = n(m.distanceMillimeters), type = String(x.exerciseType || "other").toLowerCase();
  const speed = n(m.averageSpeedMillimetersPerSecond) || (mm && dur ? mm / dur : null);
  const round = v => n(v) == null ? null : Math.round(n(v));
  return {
    id: `google-${iv.startTime}`,
    source: "google",
    name: x.displayName || "",
    type: TYPES[type] || type,
    start: `${pad(t.hours || 0)}:${pad(t.minutes || 0)}`,
    durationMin: dur ? Math.round(dur / 6) / 10 : null,
    distanceKm: mm ? Math.round(mm / 10000) / 100 : null,
    avgSpeed: speed ? speed / 1000 : null, // metres per second
    avgHR: round(m.averageHeartRateBeatsPerMinute),
    maxHR: null,
    calories: round(m.caloriesKcal),
  };
}

export function sleepHours(s) {
  const asleep = n(s.summary?.minutesAsleep);
  const span = (Date.parse(s.interval?.endTime) - Date.parse(s.interval?.startTime)) / 60000;
  const min = asleep || (span > 0 ? span : 0); // some sources send only a start and an end
  return min ? Math.round(min / 6) / 10 : null;
}

async function sync(dates, activitiesFrom) {
  const token = await accessToken();
  const from = dates.reduce((a, b) => a < b ? a : b), to = dates.reduce((a, b) => a > b ? a : b), end = addDay(to);
  const between = (field, a) => `${field} >= "${a}" AND ${field} < "${end}"`;
  const [steps, sleep, rhr, exercise] = await Promise.all([
    google(token, "steps/dataPoints:dailyRollUp", { range: { start: civil(from), end: civil(end) }, windowSizeDays: 1 }),
    points(token, "sleep", between("sleep.interval.civil_end_time", from)),
    points(token, "daily-resting-heart-rate", between("daily_resting_heart_rate.date", from)),
    activitiesFrom ? points(token, "exercise", between("exercise.interval.civil_start_time", activitiesFrom)) : [],
  ]);

  const days = Object.fromEntries(dates.map(d => [d, { steps: null, sleep: null, restingHR: null }]));
  for (const p of steps.rollupDataPoints || []) {
    const d = days[dateKey(p.civilStartTime?.date)];
    if (d && p.steps) d.steps = n(p.steps.countSum);
  }
  // A night belongs to the day you woke up. Use the longest sleep so naps don't replace it.
  for (const { sleep: s } of sleep) {
    const d = days[dateKey(s?.interval?.civilEndTime?.date)];
    if (d) d.sleep = Math.max(d.sleep || 0, sleepHours(s) || 0) || null;
  }
  for (const { dailyRestingHeartRate: r } of rhr) {
    const d = days[dateKey(r?.date)];
    if (d) d.restingHR = n(r.beatsPerMinute);
  }

  const result = { days };
  if (activitiesFrom) {
    result.activities = {};
    for (const { exercise: x } of exercise) {
      const day = dateKey(x?.interval?.civilStartTime?.date);
      if (day) (result.activities[day] ||= []).push(toActivity(x));
    }
    for (const list of Object.values(result.activities)) list.sort((a, b) => a.start.localeCompare(b.start));
    Object.assign(result, { activitiesFrom, activitiesTo: to });
  }
  return result;
}

async function finishSignIn(req, res) {
  const back = result => { res.setHeader("Location", `/?google=${result}`); return res.status(302).end(); };
  if (!stateOk(req.query.state)) return back("expired");
  if (!req.query.code) return back("cancelled");
  try {
    const t = await tokenRequest({ grant_type: "authorization_code", code: req.query.code, redirect_uri: redirectUri(req) });
    if (!t.refresh_token) return back("failed");
    await redis(["SET", TOKEN_KEY, t.refresh_token]);
    return back("connected");
  } catch (err) {
    console.error("Google Health sign-in failed:", err.status || err.name);
    return back("failed");
  }
}

const validDate = d => DATE_RE.test(d) && !Number.isNaN(Date.parse(d));

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).end();
  if (req.query.state) return finishSignIn(req, res);
  if (!same(req.headers["x-sync-key"], process.env.SYNC_KEY)) return res.status(401).json({ error: "Wrong sync key." });

  try {
    if (req.query.action === "start") {
      const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
        client_id: client().id, redirect_uri: redirectUri(req), response_type: "code", scope: SCOPES,
        access_type: "offline", prompt: "consent", state: makeState(),
      });
      return res.status(200).json({ url });
    }
    const dates = String(req.query.dates || "").split(",").filter(Boolean);
    if (!dates.length || dates.length > MAX_DAYS || !dates.every(validDate)) throw fail(400, `Pass 1-${MAX_DAYS} dates as ?dates=YYYY-MM-DD,YYYY-MM-DD`);
    const activitiesFrom = req.query.activitiesFrom || null;
    if (activitiesFrom) {
      const last = dates.reduce((a, b) => a > b ? a : b);
      const span = validDate(activitiesFrom) ? (Date.parse(last) - Date.parse(activitiesFrom)) / DAY_MS : -1;
      if (!(span >= 0 && span < MAX_ACTIVITY_DAYS)) throw fail(400, `activitiesFrom must be a date up to ${MAX_ACTIVITY_DAYS - 1} days before the last date`);
    }
    return res.status(200).json(await sync(dates, activitiesFrom));
  } catch (err) {
    if (!err.status) console.error("Google Health sync failed:", err.name);
    return res.status(err.status || 500).json({ error: err.status ? err.message : "Google Health sync failed unexpectedly.", code: err.code });
  }
}
