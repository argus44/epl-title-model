// Re-run the historical backtest from data/history.json (produced by tools/fetch_data.py).
// Writes data/backtest_configs.json, data/backtest_detail.txt, data/calibration.json, data/season_summaries.csv
// Usage: node tools/backtest.js            (takes a few minutes; ~25 configurations)
//        node tools/backtest.js --quick    (selected model + baselines only)
const fs = require('fs'), path = require('path');
const M = require('../model.js');
const DATA = p => path.join(__dirname, '..', 'data', p);
const H = JSON.parse(fs.readFileSync(DATA('history.json'), 'utf8')).seasons;
const CPS = [5, 10, 15, 20, 25, 30];
const startYear = s => +s.slice(0, 4);
const teamsOf = S => Array.from(new Set(S.matches.flatMap(m => [m.h, m.a]))).sort();

const CONFIGS = {
  hl730: { halfLifeDays: 730 },
  default: { halfLifeDays: 180 },
  leader: { mode: 'leader' },
  tableOnly: { halfLifeDays: 180, ridge: 1e7, promotedAttack: 0, promotedDefence: 0, ratingSd: 0 },
};
if (!process.argv.includes('--quick')) Object.assign(CONFIGS, {
  sd0: { halfLifeDays: 180, ratingSd: 0 }, sd05: { halfLifeDays: 180, ratingSd: 0.05 }, sd15: { halfLifeDays: 180, ratingSd: 0.15 }, sd20: { halfLifeDays: 180, ratingSd: 0.2 },
  hl90: { halfLifeDays: 90 }, hl120: { halfLifeDays: 120 }, hl270: { halfLifeDays: 270 }, hl365: { halfLifeDays: 365 }, hl540: { halfLifeDays: 540 },
  ridge2: { halfLifeDays: 180, ridge: 2 }, ridge15: { halfLifeDays: 180, ridge: 15 }, ridge30: { halfLifeDays: 180, ridge: 30 },
  promo0: { halfLifeDays: 180, promotedAttack: 0, promotedDefence: 0 }, promo40: { halfLifeDays: 180, promotedAttack: -0.4, promotedDefence: -0.4 },
  look2: { halfLifeDays: 180, lookbackSeasons: 2 }, home0: { halfLifeDays: 180, homeAdvOverride: 0 },
  hl365look2: { halfLifeDays: 365, lookbackSeasons: 2 }, hl540look2: { halfLifeDays: 540, lookbackSeasons: 2 },
  hl365sd05: { halfLifeDays: 365, ratingSd: 0.05 }, hl365ridge3: { halfLifeDays: 365, ridge: 3 },
});

// Completed seasons only (the last season in the file is assumed to be in progress unless it has n*(n-1) matches)
const complete = S => S.matches.length === teamsOf(S).length * (teamsOf(S).length - 1);

function runBT(opts) {
  const res = [];
  for (let si = 1; si < H.length; si++) {
    const S = H[si]; if (!complete(S)) continue;
    const teams = teamsOf(S), champ = M.table(S.matches, teams)[0].team, perMW = teams.length / 2;
    for (const mw of CPS) {
      const np = Math.round(mw * perMW); let probs;
      if (opts.mode === 'leader') {
        const tb = M.table(S.matches.slice().sort((x, y) => x.day - y.day).slice(0, np), teams);
        const top = tb.filter(r => r.pts === tb[0].pts).map(r => r.team);
        probs = Object.fromEntries(teams.map(t => [t, top.includes(t) ? 1 / top.length : 0]));
      } else {
        const f = M.forecast(H, si, np, Object.assign({ sims: 2000, seed: 1000 + (startYear(S.season) - 1993) * 37 + mw }, opts));
        probs = Object.fromEntries(f.sim.teams.map(t => [t.team, t.title]));
      }
      let brier = 0; for (const t of teams) brier += (probs[t] - (t === champ ? 1 : 0)) ** 2;
      const pc = probs[champ], rank = 1 + teams.filter(t => probs[t] > pc).length;
      const fav = teams.reduce((a, b) => (probs[a] >= probs[b] ? a : b));
      res.push({ s: S.season, mw, champ, pc, rank, fav, brier, ll: -Math.log(Math.max(pc, 0.002)), probs, teams });
    }
  }
  return res;
}
const r3 = x => Math.round(x * 1000) / 1000;
const mean = (a, f) => r3(a.reduce((x, r) => x + f(r), 0) / a.length);
const out = {}; let selRows;
for (const [name, o] of Object.entries(CONFIGS)) {
  const t0 = Date.now(); const rs = runBT(o); if (name === 'hl730') selRows = rs;
  const byMW = {}; rs.forEach(r => (byMW[r.mw] = byMW[r.mw] || []).push(r));
  const tr = rs.filter(r => startYear(r.s) < 2010), te = rs.filter(r => startYear(r.s) >= 2010);
  out[name] = { mw: Object.fromEntries(Object.entries(byMW).map(([w, a]) => [w, [mean(a, r => r.brier), mean(a, r => r.ll), mean(a, r => r.pc), a.filter(r => r.fav === r.champ).length]])),
    era: [mean(tr, r => r.brier), mean(te, r => r.brier), mean(tr, r => r.ll), mean(te, r => r.ll)] };
  console.log(name.padEnd(12), 'Brier sel/held-out', out[name].era[0], out[name].era[1], `(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
fs.writeFileSync(DATA('backtest_configs.json'), JSON.stringify(out));
fs.writeFileSync(DATA('backtest_detail.txt'), selRows.map(r => [r.s, r.mw, r.champ, r.pc, r.rank,
  Object.entries(r.probs).filter(([, v]) => v >= 0.005).map(([k, v]) => [k, Math.round(v * 1000) / 1000]).sort((a, b) => b[1] - a[1]).map(([t, p]) => t + ':' + p).join('|')].join('~')).join('\n') + '\n');
const bins = [0, 0.02, 0.1, 0.25, 0.5, 0.75, 1.0001], cal = bins.slice(0, -1).map(() => [0, 0, 0]);
for (const r of selRows) for (const t of r.teams) { const p = r.probs[t] >= 0.005 ? Math.round(r.probs[t] * 1000) / 1000 : 0; const b = bins.findIndex((x, i) => p >= x && p < bins[i + 1]); cal[b][0]++; cal[b][1] += p; cal[b][2] += t === r.champ ? 1 : 0; }
fs.writeFileSync(DATA('calibration.json'), JSON.stringify({ model: 'hl730', note: 'Generated by tools/backtest.js', bins: cal.map(([n, sp, w], i) => [bins[i], Math.min(1, bins[i + 1]), n, +(sp / n).toFixed(4), w]) }));
// season summaries
const lines = ['season,champion,champ_pts,champ_gd,runner_up,runner_up_pts,leader_mw10,leader_mw10_pts,champ_pos_mw10,champ_pts_mw10,n_teams'];
for (const S of H) { if (!complete(S)) continue; const teams = teamsOf(S), fin = M.table(S.matches, teams);
  const t10 = M.table(S.matches.slice().sort((a, b) => a.day - b.day).slice(0, Math.round(10 * teams.length / 2)), teams);
  const cp = t10.findIndex(r => r.team === fin[0].team) + 1;
  lines.push([S.season, fin[0].team, fin[0].pts, fin[0].gf - fin[0].ga, fin[1].team, fin[1].pts, t10[0].team, t10[0].pts, cp, t10[cp - 1].pts, teams.length].join(',')); }
fs.writeFileSync(DATA('season_summaries.csv'), lines.join('\n') + '\n');
console.log('Backtest files written. Now run: node build_data.js');
