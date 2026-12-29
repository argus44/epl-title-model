// Season story: finds the turning points of the season and measures what each match did to the title race.
// Reads data/history.json, data/fixtures.json, data/forecast_history.json. Writes data/story.json.
// Usage: node tools/build_story.js   (finished matchdays are cached inside story.json)
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const M = require('../model.js');
const DATA = p => path.join(__dirname, '..', 'data', p);
const read = (p, d) => (fs.existsSync(DATA(p)) ? JSON.parse(fs.readFileSync(DATA(p), 'utf8')) : d);
const H = read('history.json').seasons, cur = H[H.length - 1], prev = H[H.length - 2];
const FH = read('forecast_history.json', null), old = read('story.json', {});
const SIMS = 40000, r4 = x => Math.round(x * 1e4) / 1e4, r2 = x => Math.round(x * 100) / 100;
if (!FH || FH.season !== cur.season || FH.snapshots.length < 2) {
  fs.writeFileSync(DATA('story.json'), JSON.stringify({ season: cur.season, ready: false }));
  console.log('story: not enough matchweeks yet'); process.exit(0);
}
const ms = cur.matches.slice().sort((a, b) => a.day - b.day || a.h.localeCompare(b.h));
const cal = read('fixtures.json', { fixtures: [] });
const teams = [...new Set(ms.concat(cal.fixtures).flatMap(m => [m.h, m.a]))].sort();
const priorTeams = new Set(prev.matches.flatMap(m => [m.h, m.a]));
const strip = m => ({ day: m.day, h: m.h, a: m.a, hg: m.hg, ag: m.ag });

// ---- 1. what each result did to the title race ----
// One simulation per matchday, from everything known the evening before. A match's effect is
// P(title | its actual result) - P(title before it), so same-day matches do not blur together.
function stateBefore(day) {
  const played = ms.filter(m => m.day < day).map(strip);
  const fit = M.fitRatings(prev.matches.map(strip).concat(played), teams, { asOfDay: day - 1, priorTeams, halfLifeDays: M.DEFAULTS.halfLifeDays });
  return M.simulate(played, teams, fit, { sims: SIMS, seed: 77, track: true });
}
const cache = old.season === cur.season && old.sims === SIMS ? old.days || {} : {}, days = {};
let computed = 0;
for (const day of [...new Set(ms.map(m => m.day))]) {
  const today = ms.filter(m => m.day === day);
  const sig = crypto.createHash('md5').update(JSON.stringify([M.DEFAULTS, ms.filter(m => m.day <= day).map(strip)])).digest('hex').slice(0, 12);
  if (cache[day] && cache[day].sig === sig) { days[day] = cache[day]; continue; }
  const sim = stateBefore(day), base = Object.fromEntries(sim.teams.map(t => [t.team, t.title])); computed++;
  days[day] = { sig, m: today.map(m => {
    const f = sim.fixtures.find(x => x.h === m.h && x.a === m.a), k = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
    const sw = {}; for (const [t, v] of Object.entries(f.cond)) if (v[k] != null && Math.abs(v[k] - base[t]) >= 0.002) sw[t] = r4(v[k] - base[t]);
    return { h: m.h, a: m.a, hg: m.hg, ag: m.ag, p: [r4(f.pH), r4(f.pD), r4(f.pA)], k, sw };
  }) };
}
const matches = Object.entries(days).flatMap(([d, x]) => x.m.map(m => Object.assign({ day: +d }, m))).sort((a, b) => a.day - b.day);

// ---- 2. points the chances deserved (xG) ----
const pois = l => { const o = [Math.exp(-l)]; for (let i = 1; i < 16; i++) o.push(o[i - 1] * l / i); return o; };
const luck = Object.fromEntries(teams.map(t => [t, { team: t, n: 0, pts: 0, xp: 0 }]));
for (const m of ms) { if (m.hx == null) continue;
  const A = pois(m.hx), B = pois(m.ax); let w = 0, d = 0; A.forEach((p, i) => B.forEach((q, j) => { if (i > j) w += p * q; else if (i === j) d += p * q; }));
  const l = 1 - w - d, h = luck[m.h], a = luck[m.a];
  h.n++; a.n++; h.xp += 3 * w + d; a.xp += 3 * l + d; h.pts += m.hg > m.ag ? 3 : m.hg === m.ag ? 1 : 0; a.pts += m.ag > m.hg ? 3 : m.hg === m.ag ? 1 : 0; }

// ---- 3. how past champions were doing at the same stage ----
const seqOf = (list, t) => { let c = 0; return list.filter(m => m.h === t || m.a === t).map(m => { const g = m.h === t ? m.hg - m.ag : m.ag - m.hg; return (c += g > 0 ? 3 : g === 0 ? 1 : 0); }); };
const table = M.table(ms, teams), N = Math.min(...table.slice(0, 3).map(r => r.p));
const champs = [], leads = [];
for (const S of H.slice(0, -1)) {
  const ts = [...new Set(S.matches.flatMap(m => [m.h, m.a]))]; if (S.matches.length !== ts.length * (ts.length - 1)) continue;
  const s = S.matches.slice().sort((a, b) => a.day - b.day), champ = M.table(s, ts)[0].team;
  champs.push({ season: S.season, team: champ, pts: seqOf(s, champ).slice(0, 38) });
  const at = ts.map(t => [t, seqOf(s, t)[N - 1]]).sort((a, b) => b[1] - a[1]);
  leads.push({ season: S.season, team: at[0][0], lead: at[0][1] - at[1][1], won: at[0][0] === champ });
}
const curAt = teams.map(t => [t, seqOf(ms, t)[N - 1] || 0]).sort((a, b) => b[1] - a[1]);
const lead = curAt[0][1] - curAt[1][1], similar = leads.filter(l => l.lead >= lead);

// ---- 4. the chapters ----
const snaps = FH.snapshots, L = FH.latest, live = L.played !== snaps[snaps.length - 1].played;
const P = i => snaps[i].title, fav = snaps.map(s => Object.entries(s.title).sort((a, b) => b[1] - a[1])[0][0]);
const pc = x => (x < 0.1 && x > 0 ? (x * 100).toFixed(1) : Math.round(x * 100)) + '%', g = (t, i) => P(i)[t] || 0;
const iso = d => new Date(d * 864e5).toISOString().slice(0, 10);
const weekOf = i => matches.filter(m => iso(m.day) <= snaps[i].through && (i === 0 || iso(m.day) > snaps[i - 1].through));
const words = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'], num = n => words[n] || String(n);
const res = (t, m) => { const home = m.h === t, f = home ? m.hg : m.ag, a = home ? m.ag : m.hg; return { r: f > a ? 'W' : f === a ? 'D' : 'L', f, a, opp: home ? m.a : m.h, home }; };
const form = (t, i) => matches.filter(m => iso(m.day) <= snaps[i].through && (m.h === t || m.a === t)).map(m => res(t, m).r).join('');
const describe = (t, m) => { const x = res(t, m), sc = `${Math.max(x.f, x.a)}–${Math.min(x.f, x.a)}`;
  if (x.r === 'W') return x.home ? `${t} beat ${x.opp} ${sc}` : `${t} won ${sc} at ${x.opp}`;
  return `${t} ${x.r === 'D' ? 'drew' : 'lost'} ${sc} ${x.home ? 'at home to' : 'at'} ${x.opp}`; };
// the single result that moved club t furthest in direction dir during weeks [i0..i1]
function key(t, dir, i0, i1) {
  let best = null; for (let i = i0; i <= i1; i++) for (const m of weekOf(i)) { const s = (m.sw[t] || 0) * dir; if (s > 0 && (!best || s > best.s)) best = { s, m }; }
  if (!best || best.s < 0.02) return '';
  const own = [best.m.h, best.m.a].includes(t) ? t : (snapsTop.includes(best.m.h) ? best.m.h : snapsTop.includes(best.m.a) ? best.m.a : best.m.h);
  return `The result that mattered most: ${describe(own, best.m)}, which ${dir > 0 ? 'added' : 'took'} ${(best.s * 100).toFixed(0)} percentage points ${dir > 0 ? 'to' : 'off'} ${t}’s chances.`;
}
const peak = {}; snaps.forEach(s => Object.entries(s.title).forEach(([t, p]) => (peak[t] = Math.max(peak[t] || 0, p))));
const snapsTop = Object.keys(peak).filter(t => peak[t] >= 0.05);
const beats = [], add = (i, title, text, focus) => { if (!beats.some(b => b.i === i)) beats.push({ i, mw: snaps[i].mw, title, text: text.filter(Boolean).join(' '), focus }); };
const order0 = Object.entries(P(0)).sort((a, b) => b[1] - a[1]);
add(0, `${order0[0][0]} start as favourites`, [`After one round the model has ${order0[0][0]} at ${pc(order0[0][1])} and ${order0[1][0]} at ${pc(order0[1][1])}, mostly on the strength of last season. The other ${teams.length - 2} clubs share ${pc(1 - order0[0][1] - order0[1][1])}.`], [order0[0][0], order0[1][0]]);
const seg = []; fav.forEach((t, i) => { if (!i || fav[i - 1] !== t) seg.push({ t, a: i, b: i }); else seg[seg.length - 1].b = i; });
seg.forEach((S, si) => {
  if (si) { const from = seg[si - 1].t, f = form(from, S.a).match(/[LD]+$/);
    const run = f && /L/.test(f[0]) && f[0].length >= 2 ? `${from} have gone ${num(f[0].length)} games without a win.` : '';
    add(S.a, seg.slice(0, si).some(x => x.t === S.t) ? `${S.t} take it back` : `${S.t} take over`,
      [`${S.t} go from ${pc(g(S.t, S.a - 1))} to ${pc(g(S.t, S.a))} in one matchweek and pass ${from}.`, run, key(from, -1, S.a, S.a) || key(S.t, 1, S.a, S.a)], [S.t, from]); }
  // a favourite that stops winning
  let bestRun = null; for (let i = S.a; i <= S.b; i++) { const r = form(S.t, i).match(/[DL]+$/); if (r && r[0].length >= 3 && (!bestRun || r[0].length > bestRun.r.length)) bestRun = { i, r: r[0] }; }
  let pk = S.a; for (let i = S.a; i <= S.b; i++) if (g(S.t, i) > g(S.t, pk)) pk = i;
  if (g(S.t, pk) - g(S.t, S.a) >= 0.05) { const w = form(S.t, pk).match(/W+$/), n = w ? w[0].length : 0;
    const all = n === form(S.t, pk).length;
    add(pk, `${S.t} hit ${pc(g(S.t, pk))}`, [n >= 3 ? (all ? `${num(n)[0].toUpperCase() + num(n).slice(1)} games, ${num(n)} wins.` : `${num(n)[0].toUpperCase() + num(n).slice(1)} wins in a row.`) : '', `This is ${S.t}’s highest point of the season${si === seg.length - 1 ? ' so far' : ''}.`, key(S.t, 1, S.a + 1, pk)], [S.t]); }
  if (bestRun) { const i0 = Math.max(S.a, bestRun.i - bestRun.r.length + 1), rival = Object.entries(P(bestRun.i)).sort((a, b) => b[1] - a[1]).find(e => e[0] !== S.t)[0];
    const d = /^D+$/.test(bestRun.r) ? `${S.t} draw ${num(bestRun.r.length)} in a row` : `${S.t} go ${num(bestRun.r.length)} games without a win`;
    const df = g(S.t, bestRun.i) - g(S.t, Math.max(0, i0 - 1));
    add(bestRun.i, d, [Math.abs(df) < 0.08 ? `It costs them surprisingly little: ${pc(g(S.t, Math.max(0, i0 - 1)))} before the run, ${pc(g(S.t, bestRun.i))} after it.` : `Their chances slide from ${pc(g(S.t, Math.max(0, i0 - 1)))} to ${pc(g(S.t, bestRun.i))}.`, `${rival}, the closest challengers, are at ${pc(g(rival, bestRun.i))}.`], [S.t, rival]); }
});
const e = snaps.length - 1, now = Object.entries(L.title).sort((a, b) => b[1] - a[1]), dl = (L.title[now[0][0]] || 0) - g(now[0][0], live ? e : e - 1);
const nowBeat = { i: e, mw: snaps[e].mw, now: true, title: dl < -0.04 ? `${now[0][0]} wobble` : dl > 0.04 ? `${now[0][0]} pull away` : `${now[0][0]} in front`,
  text: [`${now[0][0]} are at ${pc(now[0][1])}, ${Math.abs(dl) < 0.005 ? 'unchanged' : `${dl > 0 ? 'up' : 'down'} from ${pc(now[0][1] - dl)}`} since matchweek ${snaps[live ? e : e - 1].mw}. ${now[1][0]} have ${pc(now[1][1])} and ${now[2][0]} ${pc(now[2][1])}.`, Math.abs(dl) >= 0.03 && !live ? key(now[0][0], Math.sign(dl), e, e) : ''].filter(Boolean).join(' '), focus: now.slice(0, 3).map(x => x[0]) };
const beatsOut = beats.filter(b => b.i !== e).sort((a, b) => a.i - b.i).concat(nowBeat);
const ch = seg.length - 1, F = seg[0].t, C = now[0][0];
const headline = ch === 0 ? `${C} have been favourites from day one` : ch === 1 ? `${F} had it. ${C} took it.` : ch === 2 && F === C ? `${C} had it, lost it, and took it back` : `The favourite has changed ${num(ch)} times. Right now it’s ${C}.`;

// ---- 5. what comes next ----
const sim = stateBefore(ms[ms.length - 1].day + 1), top = now.slice(0, 3).map(x => x[0]);
const next = sim.fixtures.map(f => { const c = cal.fixtures.find(x => x.h === f.h && x.a === f.a); let b = null;
  for (const t of top) { const v = f.cond[t]; if (!v || v.some(x => x == null)) continue; const s = Math.max(...v) - Math.min(...v); if (!b || s > b.s) b = { t, s: r4(s), v: v.map(r4) }; }
  return c && b && { h: f.h, a: f.a, utc: c.utc, round: c.round, p: [r4(f.pH), r4(f.pD), r4(f.pA)], best: b }; })
  .filter(x => x && x.best.s >= 0.06).sort((a, b) => a.utc.localeCompare(b.utc)).slice(0, 5);

const expectedHits = matches.reduce((a, m) => a + Math.max(...m.p), 0), hits = matches.filter(m => m.p[m.k] === Math.max(...m.p)).length;
const story = { season: cur.season, ready: true, sims: SIMS, played: ms.length, headline, beats: beatsOut, contenders: snapsTop.sort(), live,
  luck: Object.values(luck).filter(x => x.n).map(x => ({ team: x.team, n: x.n, pts: x.pts, xp: r2(x.xp) })), xgMatches: ms.filter(m => m.hx != null).length,
  champs, stage: { n: N, lead, leader: curAt[0][0], similar: similar.length, won: similar.filter(l => l.won).length, total: leads.length },
  model: { hits, expected: r2(expectedHits), n: matches.length }, next, days };
fs.writeFileSync(DATA('story.json'), JSON.stringify(story));
console.log(`story: ${computed} matchday(s) simulated, ${beatsOut.length} chapters`);
