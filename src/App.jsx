import { useState, useEffect, useRef } from "react";
import Lifts from "./Lifts.jsx";
import Progress from "./Progress.jsx";
import { mergeData } from "./cloud.js";
import { T, num } from "./theme.js";

const STORAGE_KEY = "fitness-log-entries";
const STAMPS_KEY = "fitness-log-stamps"; // when each day was last changed, for cloud merging
const GARMIN_KEY_STORAGE = "garmin-sync-key"; // the SYNC_KEY; also used for cloud save
const GARMIN_LAST_SYNC = "garmin-last-sync";
const SOURCE_STORAGE = "health-source"; // "garmin" or "google", chosen per device
const SOURCES = { garmin: { name: "Garmin", path: "/api/garmin" }, google: { name: "Google Health", path: "/api/google-health" } };
const GOOGLE_RESULT = {
  expired: "The Google sign-in took too long. Try connecting again.",
  cancelled: "Google Health wasn't connected.",
  failed: "Google Health sign-in failed. Check the setup in Vercel, then try again.",
};
const GARMIN_AUTO_SYNC_MS = 30 * 60 * 1000;
const SHEETS_URL = "https://script.google.com/macros/s/AKfycbzCVLiS6ozrmMZS0kn_2o7l-C-osS7iWOZCb_rm1Xccv-JzHVIz6Zih2gx8KWsfQmX5mA/exec";
const TARGETS = { calories: 2300, protein: 160, carbs: 245, fat: 75, steps: 10000, sleep: 7.5 };
const DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatDate(key) {
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return `${DAYS[date.getDay()]} ${d} ${MONTHS[m-1]}`;
}

function parseEntry(text) {
  const result = {};
  const t = text.toLowerCase();
  const liftContext = /bar|barbell|dumbbell|\bdb\b|\bkb\b|kettlebell|squat|deadlift|press|clean|snatch|jerk|thruster|lunge|row|wod|amrap|emom|rounds?|reps?|sets?|@|\d\s*x\s*\d/;
  const wt = t.match(/(\d+\.?\d*)\s*kg/);
  if (wt && !liftContext.test(t)) {
    const bw = parseFloat(wt[1]);
    if (bw >= 45 && bw <= 160) result.weight = bw;
  }
  const cal = t.match(/(\d{3,5})\s*(?:kcal|cal(?:ories?)?|cals?)/);
  if (cal) result.calories = parseInt(cal[1]);
  if (!result.calories) {
    const bare = t.match(/\b(1[5-9]\d\d|2[0-9]\d\d|3[0-4]\d\d)\b/);
    if (bare) result.calories = parseInt(bare[1]);
  }
  const pro = t.match(/(\d+\.?\d*)\s*g?\s*(?:protein|pro\b)/);
  if (pro) result.protein = parseFloat(pro[1]);
  if (!result.protein) {
    const short = t.match(/(\d+)p(?:\s|,|$)/);
    if (short) result.protein = parseFloat(short[1]);
  }
  const carbs = t.match(/(\d+\.?\d*)\s*g?\s*(?:carbs?|carbohydrates?)/);
  if (carbs) result.carbs = parseFloat(carbs[1]);
  const fat = t.match(/(\d+\.?\d*)\s*g?\s*fat/);
  if (fat) result.fat = parseFloat(fat[1]);
  const steps = t.match(/(\d+\.?\d*)\s*k?\s*steps?/);
  if (steps) {
    result.steps = t.match(/\d+\.?\d*k\s*steps/) ? parseFloat(steps[1]) * 1000 : parseFloat(steps[1]);
  }
  if (!result.steps) {
    const ksteps = t.match(/(\d+\.?\d*)k(?:\s|,|$)/);
    if (ksteps) result.steps = parseFloat(ksteps[1]) * 1000;
  }
  const sleep = t.match(/(\d+\.?\d*)\s*(?:hrs?|hours?)\s*(?:sleep)?/);
  if (sleep) result.sleep = parseFloat(sleep[1]);
  const sleep2 = t.match(/sleep[:\s]+(\d+\.?\d*)/);
  if (!result.sleep && sleep2) result.sleep = parseFloat(sleep2[1]);
  return result;
}

async function compressImage(base64, mediaType) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      const MAX = 1024;
      let { width, height } = img;
      if (width > MAX || height > MAX) {
        if (width > height) { height = Math.round(height * MAX / width); width = MAX; }
        else { width = Math.round(width * MAX / height); height = MAX; }
      }
      canvas.width = width; canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      resolve({ base64: canvas.toDataURL("image/jpeg", 0.82).split(",")[1], mediaType: "image/jpeg" });
    };
    img.onerror = () => resolve({ base64, mediaType });
    img.src = `data:${mediaType};base64,${base64}`;
  });
}

const CARDIO_TYPES = {
  running: "Run", treadmill_running: "Treadmill run", trail_running: "Trail run", track_running: "Track run",
  cycling: "Ride", indoor_cycling: "Bike", road_biking: "Ride", mountain_biking: "MTB", virtual_ride: "Virtual ride",
  indoor_rowing: "Row", rowing: "Row", walking: "Walk", hiking: "Hike",
  lap_swimming: "Swim", open_water_swimming: "Swim", swimming: "Swim",
  elliptical: "Elliptical", stair_climbing: "Stairs", hiit: "HIIT", strength_training: "Strength",
  cardio: "Cardio", indoor_cardio: "Cardio", fitness_equipment: "Gym",
};

function cardioName(a) {
  return CARDIO_TYPES[a.type] || (a.type || "Workout").replace(/_/g, " ").replace(/^./, c => c.toUpperCase());
}

function cardioPace(a) {
  const v = a.avgSpeed;
  if (!v || v <= 0) return null;
  const mmss = secs => `${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, "0")}`;
  if (/running|walking|hiking/.test(a.type)) return `${mmss(1000 / v)}/km`;
  if (/rowing/.test(a.type)) return `${mmss(500 / v)}/500m`;
  if (/swimming/.test(a.type)) return `${mmss(100 / v)}/100m`;
  if (/cycling|biking|ride/.test(a.type)) return `${(v * 3.6).toFixed(1)} km/h`;
  return null;
}

// e.g. "Run 5.21 km · 26 min · 5:02/km · 152 bpm"
function cardioSummary(a) {
  return [
    `${cardioName(a)}${a.distanceKm ? ` ${a.distanceKm} km` : ""}`,
    a.durationMin ? `${Math.round(a.durationMin)} min` : null,
    cardioPace(a),
    a.avgHR ? `${a.avgHR} bpm` : null,
  ].filter(Boolean).join(" · ");
}

function EditModal({ dateKey, entry, onSave, onClose }) {
  const [form, setForm] = useState({
    calories: entry?.calories ?? "",
    protein: entry?.protein ?? "",
    carbs: entry?.carbs ?? "",
    fat: entry?.fat ?? "",
    steps: entry?.steps ?? "",
    sleep: entry?.sleep ?? "",
    weight: entry?.weight ?? "",
    training: entry?.training ?? "",
  });

  function handleChange(field, value) {
    setForm(prev => ({ ...prev, [field]: value }));
  }

  function handleSave() {
    const cleaned = {};
    Object.entries(form).forEach(([k, v]) => {
      if (v === "" || v === null) return;
      cleaned[k] = k === "training" ? v : parseFloat(v);
    });
    onSave(dateKey, cleaned);
    onClose();
  }

  const fields = [
    { key: "weight", label: "Weight", unit: "kg", color: "#6ee7b7" },
    { key: "calories", label: "Calories", unit: "kcal", color: T.accent },
    { key: "protein", label: "Protein", unit: "g", color: "#f472b6" },
    { key: "carbs", label: "Carbs", unit: "g", color: "#60a5fa" },
    { key: "fat", label: "Fat", unit: "g", color: "#fbbf24" },
    { key: "steps", label: "Steps", unit: "", color: "#34d399" },
    { key: "sleep", label: "Sleep", unit: "hrs", color: "#fb923c" },
  ];

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", zIndex: 100, display: "flex", alignItems: "flex-end", justifyContent: "center" }}
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div style={{ background: T.card, borderRadius: "24px 24px 0 0", padding: "24px 20px max(28px, env(safe-area-inset-bottom))", width: "100%", maxWidth: 420 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: T.text }}>{formatDate(dateKey)}</div>
          <button onClick={onClose} aria-label="Close" style={{ background: T.line, border: "none", borderRadius: "50%", width: 36, height: 36, color: T.muted, fontSize: 18, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>✕</button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 16 }}>
          {fields.map(({ key, label, unit, color }) => (
            <div key={key}>
              <div style={{ fontSize: 11, color: T.muted, fontWeight: 600, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.04em" }}>{label}{unit ? ` (${unit})` : ""}</div>
              <input
                type="number"
                value={form[key]}
                onChange={e => handleChange(key, e.target.value)}
                style={{ width: "100%", background: T.inset, border: `1px solid ${T.line}`, borderRadius: 12, padding: "0 12px", height: 46, fontSize: 16, color: T.text, fontFamily: "inherit", outline: "none", boxSizing: "border-box" }}
              />
            </div>
          ))}
        </div>
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, color: T.muted, fontWeight: 600, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.04em" }}>Training</div>
          <input
            type="text"
            value={form.training}
            onChange={e => handleChange("training", e.target.value)}
            placeholder="e.g. CrossFit — 3 RFT ring muscle-ups..."
            style={{ width: "100%", background: T.inset, border: `1px solid ${T.line}`, borderRadius: 12, padding: "0 12px", height: 46, fontSize: 16, color: T.text, fontFamily: "inherit", outline: "none", boxSizing: "border-box" }}
          />
        </div>
        <button onClick={handleSave} style={{ width: "100%", height: 48, background: T.accent, border: "none", borderRadius: 14, color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>
          Save
        </button>
      </div>
    </div>
  );
}

const linkBtn = { background: "none", border: "none", color: T.accent, fontSize: 13, fontWeight: 600, cursor: "pointer", padding: "10px 8px", margin: "-10px -4px", fontFamily: "inherit" };
const rowBox = { display: "flex", gap: 10, alignItems: "center", background: T.inset, borderRadius: 12, padding: "10px 12px" };
function shortDay(key) { const [y, m, d] = key.split("-").map(Number); return `on ${d} ${MONTHS[m - 1]}`; }

function CameraIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
      <circle cx="12" cy="13" r="4"/>
    </svg>
  );
}

function SendIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
      <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
    </svg>
  );
}

function XIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  );
}

export default function App() {
  const [entries, setEntries] = useState({});
  const [input, setInput] = useState("");
  const [pendingImage, setPendingImage] = useState(null);
  const [messages, setMessages] = useState([
    { role: "assistant", text: "Hey Fintan 👋 Log by typing or tap the camera to send a screenshot from MFP or your workout app.\n\nE.g. \"79.2kg, 2310 cals, 168p, 11k steps, 7.5hrs\"\n\nOr ask: \"where am I going wrong with my diet?\"" }
  ]);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState("today");
  const [editingKey, setEditingKey] = useState(null);
  const messagesEnd = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    let loadedEntries = {};
    try { const s = localStorage.getItem(STORAGE_KEY); if (s) loadedEntries = JSON.parse(s) || {}; } catch {}
    try { stampsRef.current = JSON.parse(localStorage.getItem(STAMPS_KEY) || "{}") || {}; } catch {}
    prevEntriesRef.current = loadedEntries;
    setEntries(loadedEntries);
    setLoaded(true);
  }, []);

  // ----- cloud save (Upstash via /api/data) -----
  const [loaded, setLoaded] = useState(false);
  const [cloudStatus, setCloudStatus] = useState("");
  const stampsRef = useRef({});
  const prevEntriesRef = useRef({});
  const entriesRef = useRef({});
  const uploadTimer = useRef(null);
  const cloudBusy = useRef(false);
  entriesRef.current = entries;

  async function cloudSync() {
    let key = null;
    try { key = localStorage.getItem(GARMIN_KEY_STORAGE); } catch {}
    if (!key || cloudBusy.current) return;
    cloudBusy.current = true;
    try {
      const res = await fetch("/api/data", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-sync-key": key },
        body: JSON.stringify({ entries: entriesRef.current, stamps: stampsRef.current }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setCloudStatus(res.status === 503 ? "Cloud save not set up" : (data.error || "Cloud save failed")); return; }
      // Merge again with local in case something changed while the request was in flight
      const merged = mergeData(data, { entries: entriesRef.current, stamps: stampsRef.current });
      stampsRef.current = merged.stamps;
      try { localStorage.setItem(STAMPS_KEY, JSON.stringify(merged.stamps)); } catch {}
      if (JSON.stringify(merged.entries) !== JSON.stringify(entriesRef.current)) {
        prevEntriesRef.current = merged.entries; // came from the cloud, so don't re-stamp it
        setEntries(merged.entries);
      }
      const t = new Date();
      setCloudStatus(`Saved ${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}`);
    } catch {
      setCloudStatus("Offline, saved on this phone");
    } finally {
      cloudBusy.current = false;
    }
  }

  useEffect(() => {
    if (!loaded) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(entries)); } catch {}
    // Stamp the days that changed since last time, then upload shortly after
    const prev = prevEntriesRef.current, now = Date.now();
    let changed = false;
    for (const [d, e] of Object.entries(entries)) {
      if (JSON.stringify(e) !== JSON.stringify(prev[d])) { stampsRef.current = { ...stampsRef.current, [d]: now }; changed = true; }
    }
    prevEntriesRef.current = entries;
    if (changed) {
      try { localStorage.setItem(STAMPS_KEY, JSON.stringify(stampsRef.current)); } catch {}
      clearTimeout(uploadTimer.current);
      uploadTimer.current = setTimeout(cloudSync, 2500);
    }
  }, [entries, loaded]);

  // Pull from the cloud on open and whenever the app comes back to the foreground
  useEffect(() => {
    if (!loaded) return;
    cloudSync();
    const onShow = () => { if (document.visibilityState === "visible") cloudSync(); };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [loaded]);

  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const todayEntry = entries[todayKey()] || {};

  function todayLiftsText() {
    const e = entries[todayKey()] || {};
    const lifts = e.lifts?.length ? e.lifts.map(l => `${l.exercise} ${l.sets > 1 ? l.sets + "x" : ""}${l.reps} @ ${l.weight}kg`).join("; ") : "no lifts";
    const cardio = e.cardio?.length ? `; Garmin workouts: ${e.cardio.map(cardioSummary).join(" | ")}` : "";
    return `${lifts}${e.training ? `; training: ${e.training}` : ""}${cardio}`;
  }

  function buildContext() {
    const recent = Object.entries(entries)
      .sort(([a],[b]) => b.localeCompare(a)).slice(0, 14)
      .map(([k,e]) => `${formatDate(k)}: weight=${e.weight||"?"}kg, cals=${e.calories||"?"}, protein=${e.protein||"?"}g, carbs=${e.carbs||"?"}g, fat=${e.fat||"?"}g, steps=${e.steps||"?"}, sleep=${e.sleep||"?"}hrs, training=${e.training||"rest"}${e.lifts?.length ? ", lifts="+e.lifts.map(l=>`${l.exercise} ${l.weight}kg x${l.reps}`).join("|") : ""}${e.cardio?.length ? ", garmin="+e.cardio.map(cardioSummary).join("|") : ""}${e.restingHR ? `, restingHR=${e.restingHR}` : ""}`);
    return recent.length ? recent.join("\n") : "No previous entries yet.";
  }

  function handleFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target.result;
      setPendingImage({ base64: dataUrl.split(",")[1], mediaType: file.type || "image/jpeg", previewUrl: dataUrl });
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  }

  function syncToSheets(dateKey, entry) {
    const payload = {
      date: dateKey,
      weight: entry.weight || "",
      calories: entry.calories || "",
      protein: entry.protein || "",
      carbs: entry.carbs || "",
      fat: entry.fat || "",
      steps: entry.steps || "",
      sleep: entry.sleep || "",
      training: entry.training || "",
      lifts: entry.lifts ? entry.lifts.map(l => `${l.exercise} ${l.weight}kg x${l.reps}`).join("; ") : ""
    };
    fetch(SHEETS_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).catch(() => {});
  }

  const [garminStatus, setGarminStatus] = useState("");
  const [garminBusy, setGarminBusy] = useState(false);

  const [source, setSource] = useState(() => {
    try { return localStorage.getItem(SOURCE_STORAGE) === "google" ? "google" : "garmin"; } catch { return "garmin"; }
  });
  function chooseSource(src) {
    setSource(src);
    try { localStorage.setItem(SOURCE_STORAGE, src); } catch {}
  }
  function switchSource() {
    const next = source === "google" ? "garmin" : "google";
    chooseSource(next);
    syncGarmin(true, next);
  }

  // Pull steps, sleep, resting HR and workouts from the chosen source (Garmin or Google Health).
  async function syncGarmin(manual, src = source) {
    const { name, path } = SOURCES[src];
    if (garminBusy) return;
    let key = null;
    try { key = localStorage.getItem(GARMIN_KEY_STORAGE); } catch {}
    if (!key && manual) {
      key = (window.prompt("Enter your sync key (the SYNC_KEY you set in Vercel):") || "").trim();
      if (key) try { localStorage.setItem(GARMIN_KEY_STORAGE, key); } catch {}
    }
    if (!key) return;
    const y = new Date(); y.setDate(y.getDate() - 1);
    const yesterday = `${y.getFullYear()}-${String(y.getMonth()+1).padStart(2,'0')}-${String(y.getDate()).padStart(2,'0')}`;
    const wk = new Date(); wk.setDate(wk.getDate() - 6);
    const weekAgo = `${wk.getFullYear()}-${String(wk.getMonth()+1).padStart(2,'0')}-${String(wk.getDate()).padStart(2,'0')}`;
    setGarminBusy(true);
    setGarminStatus(`Syncing ${name}…`);
    try {
      const res = await fetch(`${path}?dates=${yesterday},${todayKey()}&activitiesFrom=${weekAgo}`, { headers: { "x-sync-key": key } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && data.error === "Wrong sync key.") try { localStorage.removeItem(GARMIN_KEY_STORAGE); } catch {}
        if (data.code === "connect" && manual) {
          const start = await fetch(`${path}?action=start`, { headers: { "x-sync-key": key } }).then(r => r.json());
          if (start.url) { window.location.href = start.url; return; }
        }
        setGarminStatus(data.error || `${name} sync failed (${res.status})`);
        return;
      }
      const days = data.days || {};
      setEntries(prev => {
        const updated = { ...prev };
        for (const [dateKey, d] of Object.entries(days)) {
          const fromGarmin = Object.fromEntries(Object.entries(d || {}).filter(([, v]) => v != null));
          if (!Object.keys(fromGarmin).length) continue;
          updated[dateKey] = { ...(prev[dateKey] || {}), ...fromGarmin };
          syncToSheets(dateKey, updated[dateKey]);
        }
        // Replace each synced day's workouts. Garmin also clears days it has none for; Google Health
        // doesn't, because workouts already saved from Garmin may never have been shared with it.
        if (data.activitiesFrom && data.activitiesTo) {
          const acts = data.activities || {};
          for (let d = new Date(data.activitiesFrom + "T12:00:00"); ; d.setDate(d.getDate() + 1)) {
            const k = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
            if (k > data.activitiesTo) break;
            const list = acts[k] || [];
            if (list.length) updated[k] = { ...(updated[k] || {}), cardio: list };
            else if (src === "garmin" && updated[k]?.cardio) { const { cardio, ...rest } = updated[k]; updated[k] = rest; }
          }
        }
        return updated;
      });
      try { localStorage.setItem(GARMIN_LAST_SYNC, String(Date.now())); } catch {}
      const t = new Date();
      setGarminStatus(`${name} synced ${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}`);
    } catch {
      setGarminStatus(`Couldn't reach the ${name} sync. Check your connection.`);
    } finally {
      setGarminBusy(false);
    }
  }

  // Sync automatically on open if a key is saved and the last sync was a while ago.
  useEffect(() => {
    const google = new URLSearchParams(window.location.search).get("google");
    if (google) {
      window.history.replaceState(null, "", window.location.pathname);
      if (google === "connected") { chooseSource("google"); syncGarmin(true, "google"); }
      else setGarminStatus(GOOGLE_RESULT[google] || GOOGLE_RESULT.failed);
      return;
    }
    let last = 0;
    try { last = Number(localStorage.getItem(GARMIN_LAST_SYNC)) || 0; } catch {}
    if (Date.now() - last > GARMIN_AUTO_SYNC_MS) syncGarmin(false);
  }, []);

  function handleAddLift(dateKey, lift) {
    setEntries(prev => {
      const day = prev[dateKey] || {};
      const updated = { ...prev, [dateKey]: { ...day, lifts: [...(day.lifts || []), lift] } };
      syncToSheets(dateKey, updated[dateKey]);
      return updated;
    });
  }

  function handleDeleteLift(dateKey, index) {
    setEntries(prev => {
      const day = prev[dateKey] || {};
      const updated = { ...prev, [dateKey]: { ...day, lifts: (day.lifts || []).filter((_, i) => i !== index) } };
      syncToSheets(dateKey, updated[dateKey]);
      return updated;
    });
  }

  function handleEditSave(dateKey, cleaned) {
    setEntries(prev => {
      const updated = { ...prev, [dateKey]: { ...(prev[dateKey] || {}), ...cleaned } };
      syncToSheets(dateKey, updated[dateKey]);
      return updated;
    });
  }

  async function send() {
    const text = input.trim();
    if (!text && !pendingImage) return;
    const userMessageText = text || "📷 Screenshot";
    const newUserMsg = { role: "user", text: userMessageText, image: pendingImage?.previewUrl || null };
    const newMessages = [...messages, newUserMsg];
    setMessages(newMessages);
    setInput("");
    const imageToSend = pendingImage;
    setPendingImage(null);
    setLoading(true);

    const systemPrompt = `You are a direct, knowledgeable fitness and nutrition coach for Fintan — Irish secondary school teacher, CrossFit 4-5x/week. Daily targets: ${TARGETS.calories} kcal, ${TARGETS.protein}g protein, ${TARGETS.carbs}g carbs, ${TARGETS.fat}g fat, ${TARGETS.steps} steps, 7.5hrs sleep. Fat loss plan, 300 kcal deficit, goal August 10th.

Today is ${formatDate(todayKey())} (${todayKey()}).
Already logged today: ${todayLiftsText()}

Recent log:
${buildContext()}

SCREENSHOT INSTRUCTIONS:
- MFP food diary: read every food item listed, give specific actionable feedback on meal timing, food quality, protein spread across meals, what to swap or improve. Be a coach who actually read the diary, not just the totals.
- Workout/WOD screenshot: read the full workout description and log it exactly as written (movements, weights, reps, notes). Don't summarise to just one word.
- If you see strength lifts with weights and reps, extract each one (see LIFTS RULES).

TEXT INSTRUCTIONS:
- If user describes a workout or lift, log the full description as training, not just a keyword.
- Extract strength lifts mentioned (exercise name, weight, reps, sets) following LIFTS RULES.

LIFTS RULES:
- "lifts" is ONLY for strength work done for load: e.g. back squat 5x5 @ 100kg, deadlift 3x3, strict press, a heavy single, cleans/snatches worked up to a top set.
- Do NOT put movements from a conditioning WOD/metcon/AMRAP/EMOM/intervals into "lifts" (e.g. "12 shoulder-to-overhead @ 40kg" inside a 4-min interval). Put the whole workout in "training" instead.
- Only include lifts newly reported in the latest user message. Never repeat lifts already logged today (listed above); use null if there are none new.
- Before asking whether they did strength work today, check "Already logged today" above.

RESPONSE: be direct, 2-5 sentences normally, more for detailed diet feedback. No sycophancy.

CRITICAL — always end your reply with exactly this line, no markdown, fill in what you found (null for anything not present):
LOGDATA:{"calories":null,"protein":null,"carbs":null,"fat":null,"steps":null,"sleep":null,"weight":null,"training":null,"lifts":null}

lifts format: [{"exercise":"Back squat","weight":122.5,"reps":6,"sets":3}]`;

    try {
      let userContent;
      if (imageToSend) {
        const compressed = await compressImage(imageToSend.base64, imageToSend.mediaType);
        userContent = [
          { type: "image", source: { type: "base64", media_type: compressed.mediaType, data: compressed.base64 } },
          { type: "text", text: text || "Read this screenshot, extract any data to log, and give me feedback." }
        ];
      } else {
        userContent = text;
      }

      const apiMessages = [
        ...newMessages.slice(0, -1).map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.text })),
        { role: "user", content: userContent }
      ];

      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system: systemPrompt, messages: apiMessages })
      });

      const data = await res.json();
      const fullReply = data.content?.[0]?.text || "";

      if (!fullReply) {
        setMessages(prev => [...prev, { role: "assistant", text: `Error: ${JSON.stringify(data)}` }]);
        setLoading(false);
        return;
      }

      const logMatch = fullReply.match(/LOGDATA:(\{.+\})/);
      if (logMatch) {
        try {
          const parsed = JSON.parse(logMatch[1]);
          const cleaned = Object.fromEntries(Object.entries(parsed).filter(([,v]) => v !== null));
          if (Object.keys(cleaned).length > 0) {
            const key = todayKey();
            setEntries(prev => {
              const day = prev[key] || {};
              const merged = { ...day, ...cleaned };
              if (Array.isArray(cleaned.lifts)) {
                const existing = day.lifts || [];
                const same = (a, b) => String(a.exercise).trim().toLowerCase() === String(b.exercise).trim().toLowerCase()
                  && Number(a.weight) === Number(b.weight) && Number(a.reps) === Number(b.reps);
                merged.lifts = [...existing, ...cleaned.lifts.filter(l => l?.exercise && !existing.some(x => same(x, l)))];
              }
              const updated = { ...prev, [key]: merged };
              syncToSheets(key, updated[key]);
              return updated;
            });
          }
        } catch {}
      }

      if (!imageToSend && text) {
        const localParsed = parseEntry(text);
        if (Object.keys(localParsed).length > 0) {
          const key = todayKey();
setEntries(prev => ({
  ...prev,
  [key]: { ...(prev[key] || {}), ...localParsed }
}));
  
        }
      }

      const displayReply = fullReply.replace(/\nLOGDATA:\{.+\}/, "").replace(/LOGDATA:\{.+\}/, "").trim();
      setMessages(prev => [...prev, { role: "assistant", text: displayReply }]);
    } catch (err) {
      setMessages(prev => [...prev, { role: "assistant", text: `Error: ${err.message}. Try again.` }]);
    }
    setLoading(false);
  }

  function getWeekEntries() {
    const today = new Date();
    const dayOfWeek = today.getDay();
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    const result = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(today);
      d.setDate(today.getDate() - daysSinceMonday + i);
      const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      result.push({ key, label: DAYS[d.getDay()], entry: entries[key] || null });
    }
    return result;
  }

  function exportCSV() {
    const rows = [["Date","Weight","Calories","Protein","Carbs","Fat","Steps","Sleep","Training","Lifts","Garmin workouts"]];
    Object.entries(entries).sort(([a],[b]) => a.localeCompare(b)).forEach(([key,e]) => {
      rows.push([key, e.weight??"", e.calories??"", e.protein??"", e.carbs??"", e.fat??"", e.steps??"", e.sleep??"", e.training??"", e.lifts ? e.lifts.map(l=>`${l.exercise} ${l.weight}kg x${l.reps}`).join("; ") : "", e.cardio ? e.cardio.map(cardioSummary).join("; ") : ""]);
    });
    const csv = rows.map(r => r.map(c => `"${c}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = `fintrack-${todayKey()}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  const week = getWeekEntries();
  const weekWithData = week.filter(w => w.entry);
  const avgWeight = weekWithData.filter(w => w.entry?.weight).length
    ? (weekWithData.filter(w => w.entry?.weight).reduce((s,w) => s + w.entry.weight, 0) / weekWithData.filter(w => w.entry?.weight).length).toFixed(1)
    : null;
  const canSend = !loading && (input.trim() || pendingImage);

  const tk = todayKey();
  const ateCals = todayEntry.calories || 0;
  const calsLeft = TARGETS.calories - ateCals;
  const ringPct = Math.min(ateCals / TARGETS.calories, 1);
  const allWeights = Object.entries(entries).filter(([, e]) => e?.weight > 0).sort(([a], [b]) => a.localeCompare(b));
  const latestWeight = allWeights.length ? allWeights[allWeights.length - 1] : null;
  const weightChange = allWeights.length > 1 ? latestWeight[1].weight - allWeights[0][1].weight : null;
  const workouts = (todayEntry.cardio || []).length;
  const burned = Math.round((todayEntry.cardio || []).reduce((t, a) => t + (Number(a.calories) || 0), 0));
  const trained = !!(todayEntry.training || todayEntry.lifts?.length);
  const garminOk = garminStatus.startsWith(`${SOURCES[source].name} synced`);
  const garminChip = garminBusy ? "Syncing…" : garminOk ? `${SOURCES[source].name} ${garminStatus.slice(-5)}` : `Sync ${SOURCES[source].name}`;
  const garminProblem = garminStatus && !garminOk && !garminBusy ? garminStatus : "";
  const cloudProblem = cloudStatus && !cloudStatus.startsWith("Saved") ? cloudStatus : "";
  const TITLES = { today: "Today", train: "Train", progress: "Progress", coach: "Coach" };
  const card = { background: T.card, borderRadius: 20, padding: 16 };

  const composer = (
    <div style={{ flexShrink: 0, padding: "10px 16px 4px" }}>
      {pendingImage && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 8 }}>
          <div style={{ position: "relative" }}>
            <img src={pendingImage.previewUrl} alt="Screenshot to send" style={{ height: 64, width: 64, objectFit: "cover", borderRadius: 12, display: "block" }} />
            <button onClick={() => setPendingImage(null)} aria-label="Remove screenshot" style={{ position: "absolute", top: -6, right: -6, background: T.line, border: "none", borderRadius: "50%", width: 22, height: 22, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", color: T.text, padding: 0 }}>
              <XIcon />
            </button>
          </div>
          <div style={{ fontSize: 12, color: T.muted, paddingTop: 4 }}>Screenshot ready. Add a note or just send.</div>
        </div>
      )}
      <form onSubmit={e => { e.preventDefault(); if (!canSend) return; setView("coach"); send(); }} style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input ref={fileInputRef} type="file" accept="image/*" onChange={handleFileChange} style={{ display: "none" }} />
        <button type="button" onClick={() => fileInputRef.current?.click()} disabled={loading} aria-label="Add a screenshot" style={{
          background: T.card, border: "none", borderRadius: 22, width: 44, height: 44, display: "flex", alignItems: "center", justifyContent: "center",
          cursor: "pointer", color: pendingImage ? T.good : T.muted, flexShrink: 0, opacity: loading ? 0.4 : 1
        }}><CameraIcon /></button>
        <label htmlFor="coach-input" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>Log food or ask the coach</label>
        <input id="coach-input" value={input} onChange={e => setInput(e.target.value)}
          placeholder={pendingImage ? "Add a note (optional)…" : view === "coach" ? "79.2kg, 2310 cals, 168p, 11k steps…" : "Log food or ask the coach…"}
          style={{ flex: 1, minWidth: 0, height: 44, boxSizing: "border-box", background: T.card, border: `1px solid ${T.line}`, borderRadius: 22, padding: "0 16px", fontSize: 16, color: T.text, outline: "none", fontFamily: "inherit" }} />
        {(canSend || view === "coach") && (
          <button type="submit" disabled={!canSend} aria-label="Send" style={{
            background: T.accent, border: "none", borderRadius: 22, width: 44, height: 44, display: "flex", alignItems: "center", justifyContent: "center",
            cursor: "pointer", opacity: canSend ? 1 : 0.4, flexShrink: 0
          }}><SendIcon /></button>
        )}
      </form>
    </div>
  );

  const NAV = [
    { v: "today", label: "Today", icon: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" /> },
    { v: "train", label: "Train", icon: <path d="M2 12h3M19 12h3M5 8v8M19 8v8M8 6v12M16 6v12M8 12h8" /> },
    { v: "progress", label: "Progress", icon: <path d="M3 17l6-6 4 4 8-8M15 7h6v6" /> },
    { v: "coach", label: "Coach", icon: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /> },
  ];

  return (
    <div style={{ height: "100dvh", background: T.bg, fontFamily: "Inter, -apple-system, system-ui, sans-serif", color: T.text, display: "flex", flexDirection: "column", maxWidth: 420, margin: "0 auto", overflow: "hidden" }}>

      {/* Header */}
      <div style={{ flexShrink: 0, padding: "max(16px, env(safe-area-inset-top)) 20px 0", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div>
          <div style={{ fontSize: 13, color: T.muted, fontWeight: 500 }}>{formatDate(tk)}</div>
          <h1 style={{ margin: "2px 0 0", fontSize: 28, fontWeight: 700, letterSpacing: "-0.02em" }}>{TITLES[view]}</h1>
        </div>
        <button onClick={() => syncGarmin(true)} disabled={garminBusy} title={garminStatus || `Sync steps, sleep and workouts from ${SOURCES[source].name}`} style={{
          display: "flex", alignItems: "center", gap: 6, background: T.card, border: "none", borderRadius: 999, padding: "0 12px", height: 32, marginTop: 6,
          fontSize: 12, color: T.muted, cursor: "pointer", fontFamily: "inherit", flexShrink: 0
        }}>
          <span style={{ width: 6, height: 6, borderRadius: 3, background: garminOk ? T.good : garminProblem ? T.warn : T.dim }} />{garminChip}
        </button>
      </div>
      {(garminProblem || cloudProblem) && (
        <div style={{ flexShrink: 0, padding: "6px 20px 0", fontSize: 11, color: T.warn, lineHeight: 1.4 }}>
          {[garminProblem, cloudProblem && `☁ ${cloudProblem}`].filter(Boolean).join(" · ")}
        </div>
      )}

      {/* Today */}
      {view === "today" && (
        <div style={{ flex: 1, overflowY: "auto", padding: "16px 20px 12px", display: "flex", flexDirection: "column", gap: 12 }}>
          <button onClick={() => setEditingKey(tk)} style={{ ...card, border: "none", color: T.text, textAlign: "left", cursor: "pointer", display: "flex", gap: 18, alignItems: "center", fontFamily: "inherit", padding: 18 }}>
            <svg width="96" height="96" viewBox="0 0 104 104" aria-hidden="true" style={{ flexShrink: 0 }}>
              <circle cx="52" cy="52" r="44" fill="none" stroke={T.line} strokeWidth="10" />
              <circle cx="52" cy="52" r="44" fill="none" stroke={calsLeft < 0 ? T.warn : T.accent} strokeWidth="10" strokeLinecap="round"
                strokeDasharray={`${(ringPct * 276.5).toFixed(1)} 276.5`} transform="rotate(-90 52 52)" style={{ transition: "stroke-dasharray 0.5s ease" }} />
            </svg>
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 8 }}>
              <div>
                <div style={{ ...num, fontSize: 34, fontWeight: 700, lineHeight: 1 }}>
                  {Math.abs(calsLeft).toLocaleString()} <span style={{ fontSize: 15, color: T.muted, fontFamily: "Inter, sans-serif", fontWeight: 500 }}>{calsLeft < 0 ? "kcal over" : "kcal left"}</span>
                </div>
                <div style={{ fontSize: 12, color: T.muted, marginTop: 2 }}>{ateCals.toLocaleString()} of {TARGETS.calories.toLocaleString()} eaten</div>
              </div>
              {[["Protein", "protein"], ["Carbs", "carbs"], ["Fat", "fat"]].map(([lbl, k]) => (
                <div key={k} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: T.muted }}>
                  <span style={{ width: 46 }}>{lbl}</span>
                  <div style={{ flex: 1, height: 5, background: T.line, borderRadius: 3 }}>
                    <div style={{ width: `${Math.min((todayEntry[k] || 0) / TARGETS[k], 1) * 100}%`, height: 5, background: T.text, borderRadius: 3 }} />
                  </div>
                  <span style={{ ...num, width: 52, textAlign: "right", color: T.text, fontSize: 13 }}>{todayEntry[k] != null ? Math.round(todayEntry[k]) : "—"}/{TARGETS[k]}</span>
                </div>
              ))}
            </div>
          </button>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
            <div style={{ ...card, borderRadius: 16, padding: 12 }}>
              <div style={{ fontSize: 11, color: T.muted, fontWeight: 600 }}>Steps</div>
              <div style={{ ...num, fontSize: 26, fontWeight: 700, marginTop: 2 }}>{todayEntry.steps != null ? Math.round(todayEntry.steps).toLocaleString() : "—"}</div>
              <div style={{ height: 4, background: T.line, borderRadius: 2, marginTop: 6 }}>
                <div style={{ width: `${Math.min((todayEntry.steps || 0) / TARGETS.steps, 1) * 100}%`, height: 4, background: T.good, borderRadius: 2 }} />
              </div>
            </div>
            <div style={{ ...card, borderRadius: 16, padding: 12 }}>
              <div style={{ fontSize: 11, color: T.muted, fontWeight: 600 }}>Burned</div>
              <div style={{ ...num, fontSize: 26, fontWeight: 700, marginTop: 2 }}>{burned ? burned.toLocaleString() : "—"}</div>
              <div style={{ fontSize: 11, color: workouts || trained ? T.good : T.muted, marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {workouts ? `${workouts} workout${workouts > 1 ? "s" : ""} ✓` : trained ? "Trained ✓" : "No workout yet"}
              </div>
            </div>
            <div style={{ ...card, borderRadius: 16, padding: 12 }}>
              <div style={{ fontSize: 11, color: T.muted, fontWeight: 600 }}>Weight</div>
              <div style={{ ...num, fontSize: 26, fontWeight: 700, marginTop: 2 }}>{latestWeight ? latestWeight[1].weight.toFixed(1) : "—"}</div>
              <div style={{ fontSize: 11, color: weightChange != null && weightChange <= 0 ? T.good : T.muted, marginTop: 4 }}>
                {weightChange != null
                  ? `${weightChange > 0 ? "+" : weightChange < 0 ? "−" : ""}${Math.abs(weightChange).toFixed(1)} since ${MONTHS[Number(allWeights[0][0].slice(5, 7)) - 1]}`
                  : latestWeight && latestWeight[0] !== tk ? shortDay(latestWeight[0]) : "kg"}
              </div>
            </div>
          </div>

          <div style={{ ...card, display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Training</h2>
              <div style={{ display: "flex", gap: 4 }}>
                <button onClick={() => setEditingKey(tk)} style={linkBtn}>Edit</button>
                <button onClick={() => setView("train")} style={linkBtn}>Log lift</button>
              </div>
            </div>
            {todayEntry.training
              ? <div style={{ fontSize: 13, color: T.soft, lineHeight: 1.45 }}>{todayEntry.training}</div>
              : !(todayEntry.cardio?.length || todayEntry.lifts?.length) && <div style={{ fontSize: 13, color: T.muted, lineHeight: 1.45 }}>Nothing logged yet. Tell the coach what you did, e.g. "5 rounds: 10 thrusters 40kg, 400m run".</div>}
            {(todayEntry.cardio || []).map(a => (
              <div key={a.id ?? a.start} style={rowBox}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={T.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="13" cy="4" r="2" /><path d="M7 21l3-6 3 2v4M6 12l3-4 4 2 3-2 2 3" /></svg>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{cardioName(a)}{a.distanceKm ? ` · ${a.distanceKm} km` : ""}</div>
                  <div style={{ fontSize: 11, color: T.muted }}>{[a.start, a.durationMin ? `${Math.round(a.durationMin)} min` : null, cardioPace(a), a.avgHR ? `${a.avgHR} bpm` : null].filter(Boolean).join(" · ")}</div>
                </div>
                <span style={{ fontSize: 10, fontWeight: 700, color: T.muted, letterSpacing: "0.06em" }}>{a.source === "google" ? "GOOGLE" : "GARMIN"}</span>
              </div>
            ))}
            {(todayEntry.lifts || []).map((l, i) => (
              <div key={i} style={rowBox}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={T.text} strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M2 12h3M19 12h3M5 8v8M19 8v8M8 6v12M16 6v12M8 12h8" /></svg>
                <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600 }}>{l.exercise} · {l.sets > 1 ? `${l.sets} × ` : ""}{l.reps} @ {l.weight} kg</div>
              </div>
            ))}
          </div>

          <div style={{ ...card, padding: "6px 16px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "8px 0 4px" }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>This week</h2>
              {avgWeight && <span style={{ fontSize: 12, color: T.muted }}>avg <span style={{ ...num, fontSize: 15, color: T.text }}>{avgWeight}</span> kg</span>}
            </div>
            {week.map(({ key, label, entry }) => {
              const bits = entry ? [
                entry.calories != null && `${entry.calories} kcal`,
                entry.protein != null && `${entry.protein}p`,
                entry.steps != null && `${entry.steps >= 1000 ? (entry.steps / 1000).toFixed(1) + "k" : entry.steps} steps`,
                (entry.lifts?.length || entry.cardio?.length || entry.training) && "trained",
              ].filter(Boolean).join(" · ") : "";
              return (
                <button key={key} onClick={() => setEditingKey(key)} style={{
                  display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 44, padding: "6px 0", background: "none", border: "none",
                  borderTop: `1px solid ${T.line}`, color: T.text, textAlign: "left", cursor: "pointer", fontFamily: "inherit"
                }}>
                  <span style={{ width: 34, fontSize: 13, fontWeight: 700, color: key === tk ? T.accent : T.text }}>{label}</span>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: T.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{bits || (key > tk ? "" : "Tap to add")}</span>
                  {entry?.weight && <span style={{ ...num, fontSize: 16, fontWeight: 700 }}>{entry.weight.toFixed(1)}</span>}
                </button>
              );
            })}
          </div>
          <button onClick={switchSource} disabled={garminBusy} style={{ ...linkBtn, color: T.muted, alignSelf: "center" }}>{source === "google" ? "Sync straight from Garmin instead" : "Sync from Google Health instead"}</button>
          <button onClick={exportCSV} style={{ ...linkBtn, color: T.muted, alignSelf: "center" }}>Export all data (CSV)</button>
        </div>
      )}

      {/* Coach */}
      {view === "coach" && (
        <div style={{ flex: 1, overflowY: "auto", padding: "16px 16px 8px" }}>
          {messages.map((m, i) => (
            <div key={i} style={{ marginBottom: 12, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
              {m.image && (
                <div style={{ marginBottom: 4, borderRadius: 14, overflow: "hidden", maxWidth: "60%" }}>
                  <img src={m.image} alt="Screenshot you sent" style={{ display: "block", width: "100%", maxHeight: 180, objectFit: "cover" }} />
                </div>
              )}
              {m.text && (
                <div style={{
                  maxWidth: "82%", padding: "10px 14px",
                  background: m.role === "user" ? T.accent : T.card,
                  borderRadius: m.role === "user" ? "18px 18px 4px 18px" : "18px 18px 18px 4px",
                  fontSize: 14, lineHeight: 1.5, color: m.role === "user" ? "#fff" : T.soft, whiteSpace: "pre-wrap"
                }}>{m.text}</div>
              )}
            </div>
          ))}
          {loading && (
            <div style={{ display: "flex", gap: 4, padding: "12px 14px", background: T.card, borderRadius: "18px 18px 18px 4px", width: "fit-content" }}>
              {[0, 1, 2].map(i => <div key={i} style={{ width: 6, height: 6, borderRadius: "50%", background: T.muted, animation: `pulse 1.2s ${i * 0.2}s infinite` }} />)}
            </div>
          )}
          <div ref={messagesEnd} />
        </div>
      )}

      {view === "progress" && <Progress entries={entries} />}
      {view === "train" && <Lifts entries={entries} onAddLift={handleAddLift} onDeleteLift={handleDeleteLift} />}

      {(view === "today" || view === "coach") && composer}

      {/* Bottom tabs */}
      <nav aria-label="Main" style={{ flexShrink: 0, display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", padding: "6px 8px max(10px, env(safe-area-inset-bottom))", background: T.bg, borderTop: `1px solid ${T.card}` }}>
        {NAV.map(n => (
          <button key={n.v} onClick={() => setView(n.v)} aria-current={view === n.v ? "page" : undefined} style={{
            display: "flex", flexDirection: "column", alignItems: "center", gap: 3, minHeight: 48, justifyContent: "center",
            background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
            fontSize: 11, fontWeight: 600, color: view === n.v ? T.text : T.dim
          }}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={view === n.v ? T.accent : "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{n.icon}</svg>
            {n.label}
          </button>
        ))}
      </nav>

      {editingKey && (
        <EditModal dateKey={editingKey} entry={entries[editingKey]} onSave={handleEditSave} onClose={() => setEditingKey(null)} />
      )}

      <style>{`
        @keyframes pulse { 0%, 100% { opacity: 0.3; transform: scale(0.8); } 50% { opacity: 1; transform: scale(1); } }
        input::placeholder { color: ${T.dim}; }
        button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; }
      `}</style>
    </div>
  );
}
