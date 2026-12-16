import { useMemo, useState } from "react";
import { T, num } from "./theme.js";
import { flattenLifts, fmtKg, e1rm, fromKey, toKey, shortDate, niceStep } from "./Lifts.jsx";

const C = {
  card: T.card, line: T.line, text: T.text, muted: T.muted, dim: T.dim,
  weight: T.good, lift: T.accent, run: T.run, streak: T.warn, gold: T.pr,
};
const LIFT_MARKS = [40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 250];
const RUN_MARKS = [[5, "5 km"], [10, "10 km"], [15, "15 km"], [21.1, "half marathon"], [42.2, "marathon"]];
const STREAK_MARKS = [7, 14, 30, 60, 100, 200, 365];

const label = { fontSize: 11, color: C.muted, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.06em" };
const sectionTitle = { fontSize: 15, fontWeight: 700, color: C.text, margin: "20px 0 10px" };
const card = { background: C.card, borderRadius: 20, padding: 16 };

const isRun = a => /running/.test(a.type || "");
const pace = a => (a.avgSpeed > 0 ? 1000 / a.avgSpeed : null); // seconds per km
const mmss = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const hasData = e => e && Object.keys(e).length > 0;
const km = v => String(Math.round((v || 0) * 100) / 100);

function daysBetween(a, b) { return Math.round((fromKey(b) - fromKey(a)) / 864e5); }

// Every milestone, oldest first: lift PRs and round numbers, body weight lows, run records, logging streaks.
function buildMilestones(entries) {
  const events = [];

  // Lifts
  const byLift = new Map();
  for (const r of flattenLifts(entries)) { if (!byLift.has(r.key)) byLift.set(r.key, []); byLift.get(r.key).push(r); }
  for (const list of byLift.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.idx - b.idx);
    let best = list[0].weight;
    for (const r of list.slice(1)) {
      if (r.weight <= best) continue;
      const mark = LIFT_MARKS.filter(m => best < m && r.weight >= m).pop();
      events.push({
        date: r.date, kind: "lift", big: !!mark,
        title: mark ? `First ${mark} kg ${r.name.toLowerCase()}` : `${r.name} PR`,
        detail: `${r.sets > 1 ? `${r.sets}×` : ""}${r.reps} @ ${fmtKg(r.weight)} kg, up ${fmtKg(r.weight - best)} kg`,
      });
      best = r.weight;
    }
  }

  // Body weight: each whole kg below the starting weight
  const weights = Object.entries(entries).filter(([, e]) => e?.weight > 0).sort(([a], [b]) => a.localeCompare(b));
  if (weights.length) {
    const start = weights[0][1].weight;
    let reached = 0;
    for (const [date, e] of weights.slice(1)) {
      const down = Math.floor(start - e.weight + 1e-9);
      if (down > reached) {
        events.push({ date, kind: "weight", big: down % 5 === 0, title: `Down ${down} kg`, detail: `${e.weight.toFixed(1)} kg, from ${start.toFixed(1)} kg` });
        reached = down;
      }
    }
  }

  // Runs from Garmin
  const runs = Object.entries(entries)
    .flatMap(([date, e]) => (e?.cardio || []).filter(isRun).map(a => ({ ...a, date })))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.start || "").localeCompare(b.start || ""));
  let longest = 0, fastest = null, runCount = 0;
  for (const a of runs) {
    const dist = a.distanceKm || 0;
    const mark = RUN_MARKS.filter(([m]) => longest < m && dist >= m).pop();
    if (mark) events.push({ date: a.date, kind: "run", big: true, title: `First ${mark[1]} run`, detail: `${km(dist)} km${pace(a) ? ` at ${mmss(pace(a))}/km` : ""}` });
    else if (runCount > 0 && dist > longest) events.push({ date: a.date, kind: "run", title: "Longest run", detail: `${km(dist)} km, up from ${km(longest)} km` });
    if (dist >= 5 && pace(a)) {
      if (fastest !== null && pace(a) < fastest) events.push({ date: a.date, kind: "run", title: "Fastest 5 km+ run", detail: `${mmss(pace(a))}/km over ${km(dist)} km` });
      if (fastest === null || pace(a) < fastest) fastest = pace(a);
    }
    longest = Math.max(longest, dist);
    runCount++;
  }

  // Logging streaks
  const days = Object.keys(entries).filter(d => hasData(entries[d])).sort();
  let streak = 0, bestStreak = 0, prev = null;
  for (const d of days) {
    streak = prev && daysBetween(prev, d) === 1 ? streak + 1 : 1;
    // only count a streak milestone the first time you reach it
    if (STREAK_MARKS.includes(streak) && streak > bestStreak) events.push({ date: d, kind: "streak", big: streak >= 30, title: `${streak}-day logging streak`, detail: "Logged something every day" });
    bestStreak = Math.max(bestStreak, streak);
    prev = d;
  }

  return events.sort((a, b) => b.date.localeCompare(a.date));
}

function currentStreak(entries) {
  let d = new Date();
  if (!hasData(entries[toKey(d)])) d.setDate(d.getDate() - 1); // today not logged yet doesn't break it
  let n = 0;
  while (hasData(entries[toKey(d)])) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

function WeightChart({ points }) {
  const W = 360, H = 170, L = 34, R = 14, T = 14, B = 24;
  const vals = points.map(p => p.w);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < 2) { lo -= 1; hi += 1; }
  const step = niceStep(hi - lo) || 1;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const t0 = fromKey(points[0].date).getTime(), t1 = fromKey(points[points.length - 1].date).getTime();
  const x = d => (t1 === t0 ? (L + W - R) / 2 : L + (fromKey(d).getTime() - t0) / (t1 - t0) * (W - L - R));
  const y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const ticks = []; for (let v = lo; v <= hi + 1e-9; v += step) ticks.push(v);
  // 7-day rolling average
  const avg = points.map(p => {
    const win = points.filter(q => q.date <= p.date && daysBetween(q.date, p.date) < 7);
    return { date: p.date, w: win.reduce((s, q) => s + q.w, 0) / win.length };
  });
  const path = avg.map((p, i) => `${i ? "L" : "M"}${x(p.date).toFixed(1)} ${y(p.w).toFixed(1)}`).join(" ");
  const labels = [points[0], points[Math.floor(points.length / 2)], points[points.length - 1]].filter((p, i, a) => a.findIndex(q => q.date === p.date) === i);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: "block" }}>
      {ticks.map(v => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={C.line} />
          <text x={L - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill={C.dim}>{fmtKg(v)}</text>
        </g>
      ))}
      {labels.map(p => <text key={p.date} x={Math.min(Math.max(x(p.date), L + 14), W - R - 14)} y={H - 7} textAnchor="middle" fontSize={10} fill={C.dim}>{shortDate(p.date)}</text>)}
      {points.map(p => <circle key={p.date} cx={x(p.date)} cy={y(p.w)} r={2} fill={C.weight} opacity={0.35} />)}
      <path d={path} fill="none" stroke={C.weight} strokeWidth={2.5} strokeLinejoin="round" />
      <circle cx={x(avg[avg.length - 1].date)} cy={y(avg[avg.length - 1].w)} r={4.5} fill={C.weight} />
    </svg>
  );
}

const KIND = {
  lift: { color: C.lift, tag: "LIFT" },
  weight: { color: C.weight, tag: "WEIGHT" },
  run: { color: C.run, tag: "RUN" },
  streak: { color: C.streak, tag: "STREAK" },
};

export default function Progress({ entries }) {
  const [showAll, setShowAll] = useState(false);
  const milestones = useMemo(() => buildMilestones(entries), [entries]);
  const today = toKey(new Date());
  const monthPrefix = today.slice(0, 7);

  const weights = Object.entries(entries).filter(([, e]) => e?.weight > 0).sort(([a], [b]) => a.localeCompare(b)).map(([date, e]) => ({ date, w: e.weight }));
  const monthDays = Object.entries(entries).filter(([d]) => d.startsWith(monthPrefix));
  const trainingDays = monthDays.filter(([, e]) => e?.training || e?.lifts?.length || e?.cardio?.length).length;
  const monthKm = monthDays.reduce((s, [, e]) => s + (e?.cardio || []).reduce((t, a) => t + (a.distanceKm || 0), 0), 0);
  const prs30 = milestones.filter(m => m.kind === "lift" && daysBetween(m.date, today) < 30).length;
  const streak = currentStreak(entries);

  const lifts = new Map();
  for (const r of flattenLifts(entries)) {
    const cur = lifts.get(r.key);
    if (!cur || r.weight > cur.weight) lifts.set(r.key, { name: r.name, weight: r.weight, reps: r.reps, date: r.date, e1: Math.max(cur?.e1 || 0, e1rm(r.weight, r.reps)) });
    else cur.e1 = Math.max(cur.e1, e1rm(r.weight, r.reps));
  }
  const liftBests = [...lifts.values()].sort((a, b) => b.date.localeCompare(a.date));

  const shown = showAll ? milestones : milestones.slice(0, 12);
  const stats = [
    { v: streak, l: "day streak", c: C.streak },
    { v: trainingDays, l: "training days this month", c: C.text },
    { v: prs30, l: "lift PRs in 30 days", c: C.gold },
    { v: monthKm ? monthKm.toFixed(1) : 0, l: "km this month", c: C.run },
  ];

  return (
    <div style={{ flex: 1, overflowY: "auto", padding: "16px 20px 20px" }}>
      {milestones[0] && (
        <div style={{ background: T.accent, color: "#fff", borderRadius: 20, padding: "16px 18px", marginBottom: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", opacity: 0.85 }}>Latest milestone · {shortDate(milestones[0].date)}</div>
          <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{milestones[0].title}</div>
          <div style={{ fontSize: 13, opacity: 0.9, marginTop: 2 }}>{milestones[0].detail}</div>
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        {stats.map(s => (
          <div key={s.l} style={{ ...card, borderRadius: 16, padding: "10px 12px" }}>
            <div style={{ ...num, fontSize: 26, fontWeight: 700, color: s.c, lineHeight: 1.1 }}>{s.v}</div>
            <div style={{ fontSize: 11, color: C.muted, fontWeight: 600 }}>{s.l}</div>
          </div>
        ))}
      </div>

      <div style={sectionTitle}>Body weight</div>
      {weights.length ? (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginBottom: 8 }}>
            <div>
              <div style={label}>Now</div>
              <div style={{ ...num, fontSize: 34, fontWeight: 700, lineHeight: 1.1 }}>{weights[weights.length - 1].w.toFixed(1)}<span style={{ fontSize: 12, color: C.dim }}> kg</span></div>
            </div>
            <div style={{ textAlign: "right", fontSize: 12, lineHeight: 1.6 }}>
              <div><span style={{ color: C.dim }}>started </span><span style={{ fontWeight: 700 }}>{weights[0].w.toFixed(1)} kg</span><span style={{ color: C.dim }}> · {shortDate(weights[0].date)}</span></div>
              {(() => { const d = weights[weights.length - 1].w - weights[0].w; return (
                <div><span style={{ color: C.dim }}>change </span><span style={{ fontWeight: 700, color: d <= 0 ? C.weight : "#f97316" }}>{d > 0 ? "+" : d < 0 ? "−" : ""}{Math.abs(d).toFixed(1)} kg</span></div>
              ); })()}
              <div><span style={{ color: C.dim }}>lowest </span><span style={{ fontWeight: 700 }}>{Math.min(...weights.map(p => p.w)).toFixed(1)} kg</span></div>
            </div>
          </div>
          {weights.length > 1 && <WeightChart points={weights} />}
          <div style={{ fontSize: 10, color: C.dim, marginTop: 4 }}>Line is your 7-day average; dots are daily weigh-ins.</div>
        </div>
      ) : (
        <div style={{ ...card, color: C.dim, fontSize: 12 }}>Log a weigh-in (e.g. "79.2kg") and your trend shows up here.</div>
      )}

      <div style={sectionTitle}>Milestones</div>
      {milestones.length === 0 ? (
        <div style={{ ...card, color: C.dim, fontSize: 12, lineHeight: 1.5 }}>
          PRs, first 100 kg lifts, weight lost, longest runs and logging streaks will collect here as you log.
        </div>
      ) : (
        <div style={{ ...card, padding: "4px 14px" }}>
          {shown.map((m, i) => (
            <div key={`${m.date}-${m.title}-${i}`} style={{ display: "flex", gap: 10, padding: "10px 0", borderTop: i ? `1px solid ${C.line}` : "none" }}>
              <div style={{ width: 8, height: 8, borderRadius: 4, marginTop: 5, flexShrink: 0, background: KIND[m.kind].color, boxShadow: m.big ? `0 0 0 3px ${C.card}, 0 0 0 4px ${KIND[m.kind].color}` : "none" }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: m.big ? C.gold : C.text }}>{m.title}</span>
                  <span style={{ fontSize: 11, color: C.dim, whiteSpace: "nowrap" }}>{shortDate(m.date)}</span>
                </div>
                <div style={{ fontSize: 11, color: C.muted }}>
                  <span style={{ color: KIND[m.kind].color, fontWeight: 700, fontSize: 9, letterSpacing: "0.06em", marginRight: 6 }}>{KIND[m.kind].tag}</span>{m.detail}
                </div>
              </div>
            </div>
          ))}
          {milestones.length > 12 && (
            <button onClick={() => setShowAll(v => !v)} style={{ width: "100%", padding: "10px 0", background: "none", border: "none", borderTop: `1px solid ${C.line}`, color: C.lift, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
              {showAll ? "Show fewer" : `Show all ${milestones.length}`}
            </button>
          )}
        </div>
      )}

      {liftBests.length > 0 && (
        <>
          <div style={sectionTitle}>Best lifts</div>
          <div style={{ ...card, padding: "4px 14px" }}>
            {liftBests.map((l, i) => (
              <div key={l.name} style={{ display: "flex", alignItems: "baseline", gap: 8, padding: "10px 0", borderTop: i ? `1px solid ${C.line}` : "none", fontSize: 13 }}>
                <span style={{ flex: 1, minWidth: 0, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{l.name}</span>
                <span style={{ ...num, fontWeight: 700, fontSize: 18 }}>{fmtKg(l.weight)}<span style={{ fontSize: 10, color: C.dim }}> kg</span></span>
                <span style={{ color: C.dim, width: 74, textAlign: "right" }}>1RM ~{Math.round(l.e1)}</span>
                <span style={{ color: C.dim, width: 44, textAlign: "right" }}>{shortDate(l.date)}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
