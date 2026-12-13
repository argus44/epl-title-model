// Recompute the title forecast after every completed matchweek and keep a history of it.
// Reads data/history.json + data/fixtures.json (from tools/fetch_data.py).
// Writes data/forecast_history.json and refreshes data/provenance.json.
// Usage: node tools/update_forecast.js [--rebuild]
const fs = require('fs'), path = require('path');
const M = require('../model.js');
const DATA = p => path.join(__dirname, '..', 'data', p);
const rebuild = process.argv.includes('--rebuild');

const hist = JSON.parse(fs.readFileSync(DATA('history.json'), 'utf8'));
const H = hist.seasons.slice(-3);                      // current season + two look-back seasons
const CUR = H.length - 1, cur = H[CUR];
if (!cur.matches.length) { console.log('No matches played yet in', cur.season, '- nothing to forecast.'); process.exit(0); }
const fx = fs.existsSync(DATA('fixtures.json')) ? JSON.parse(fs.readFileSync(DATA('fixtures.json'), 'utf8')) : null;
const rounds = fx && fx.season === cur.season ? fx.rounds || {} : {};
const played = cur.matches.slice().sort((a, b) => a.day - b.day);
const teams = Array.from(new Set(played.flatMap(m => [m.h, m.a])));
const perRound = teams.length / 2;
const DEFAULT = { sims: 10000, seed: 2627 };           // the app's default (backtested) settings
const iso = d => new Date(d * 864e5).toISOString().slice(0, 10);

// ---- which matchweeks are complete, and the cut-off date for each ----
// A matchweek k is complete when every fixture with round <= k has been played, except fixtures
// that were rescheduled (still unplayed while later rounds were played). Its snapshot uses every
// match played on or before the day the last on-schedule match of round k was played.
function completedRounds() {
  const out = [];
  const byRound = {};
  for (const [k, r] of Object.entries(rounds)) (byRound[r] = byRound[r] || []).push(k);
  const playedKey = new Map(played.map(m => [m.h + '|' + m.a, m]));
  const maxR = Math.max(0, ...Object.values(rounds));
  if (maxR) {
    for (let r = 1; r <= maxR; r++) {
      const keys = byRound[r] || []; const done = keys.filter(k => playedKey.has(k)).map(k => playedKey.get(k).day);
      if (!done.length) break;
      // a round counts once >= 80% of it is played and nothing from the next round is still to come before its last match
      if (done.length < Math.ceil(keys.length * 0.8)) break;
      done.sort((a, b) => a - b);
      const median = done[Math.floor(done.length / 2)];
      const onSchedule = done.filter(d => d - median <= 6);          // ignore matches moved weeks later
      const pending = keys.length - done.length;
      const nextKeys = byRound[r + 1] || [];
      const nextPlayed = nextKeys.filter(k => playedKey.has(k)).length;
      if (pending > 0 && nextPlayed === 0) break;                     // round still in progress
      out.push({ mw: r, cutoff: Math.max(...onSchedule) });
    }
  } else {                                                           // no calendar: every 10 matches by date
    for (let r = 1; r * perRound <= played.length; r++) out.push({ mw: r, cutoff: played[r * perRound - 1].day });
  }
  return out;
}

function snapshot(nPlayed, extra) {
  const f = M.forecast(H, CUR, nPlayed, DEFAULT);
  const r4 = x => Math.round(x * 10000) / 10000;
  const t = M.table(f.played, f.teams);
  return Object.assign({
    played: nPlayed, through: iso(f.asOfDay), seasonGames: teams.length * (teams.length - 1),
    leader: t[0].team, leaderPts: t[0].pts,
    title: Object.fromEntries(f.sim.teams.filter(x => x.title >= 0.0005).map(x => [x.team, r4(x.title)])),
    top4: Object.fromEntries(f.sim.teams.map(x => [x.team, r4(x.top4)])),
    xPts: Object.fromEntries(f.sim.teams.map(x => [x.team, Math.round(x.xPts * 10) / 10])),
    winPts: f.sim.winPts
  }, extra);
}

let H0 = fs.existsSync(DATA('forecast_history.json')) ? JSON.parse(fs.readFileSync(DATA('forecast_history.json'), 'utf8')) : null;
if (!H0 || H0.season !== cur.season || rebuild) H0 = { season: cur.season, model: 'default settings, 10,000 simulations, seed 2627', snapshots: [], latest: null };
const have = new Map(H0.snapshots.map(s => [s.mw, s]));
let changed = false;
for (const { mw, cutoff } of completedRounds()) {
  const n = played.filter(m => m.day <= cutoff).length;
  const old = have.get(mw);
  if (old && old.played === n) continue;                             // unchanged
  const snap = snapshot(n, { mw, computed: new Date().toISOString().slice(0, 16) + 'Z' });
  have.set(mw, snap); changed = true;
  console.log(`MW${mw}: ${n} matches through ${snap.through} -> ` + Object.entries(snap.title).slice(0, 3).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`).join(', '));
}
H0.snapshots = Array.from(have.values()).sort((a, b) => a.mw - b.mw);
if (!H0.latest || H0.latest.played !== played.length) {
  H0.latest = snapshot(played.length, { computed: new Date().toISOString().slice(0, 16) + 'Z' }); changed = true;
}
fs.writeFileSync(DATA('forecast_history.json'), JSON.stringify(H0, null, 1));

// ---- provenance ----
const prov = JSON.parse(fs.readFileSync(DATA('provenance.json'), 'utf8'));
prov.retrieved = hist.retrieved || prov.retrieved;
prov.current_through = iso(played[played.length - 1].day);
prov.current_matches = played.length;
prov.season = cur.season;
prov.added_from_fixturedownload = played.filter(m => m.src === 'fd2').length;
prov.added_from_espn = played.filter(m => m.src === 'espn').length;
if (fx) { prov.fixtures_retrieved = fx.retrieved; prov.score_mismatches = fx.score_mismatches || []; prov.unmatched_names = fx.unmatched_names || []; }
fs.writeFileSync(DATA('provenance.json'), JSON.stringify(prov, null, 2));
console.log(changed ? 'forecast history updated' : 'no new results', `| ${played.length} matches, latest through ${prov.current_through}`);
