// Past title races for the History page. Reads data/history.json, writes data/history_story.json.
// Usage: node tools/build_history.js
const fs = require('fs'), path = require('path'), M = require('../model.js');
const DATA = p => path.join(__dirname, '..', 'data', p);
const H = JSON.parse(fs.readFileSync(DATA('history.json'), 'utf8')).seasons;
const iso = d => new Date(d * 864e5).toISOString().slice(0, 10), out = [];
for (const S of H) {
  const teams = [...new Set(S.matches.flatMap(m => [m.h, m.a]))], n = teams.length;
  if (!n || S.matches.length !== n * (n - 1)) continue;                      // completed seasons only
  const ms = S.matches.slice().sort((a, b) => a.day - b.day), T = M.table(ms, teams), champ = T[0].team, G = 2 * (n - 1);
  const st = Object.fromEntries(teams.map(t => [t, { p: 0, gd: 0, gf: 0, g: 0, path: [], ten: null }]));
  const add = (t, f, a) => { const s = st[t]; s.g++; s.p += f > a ? 3 : f === a ? 1 : 0; s.gd += f - a; s.gf += f; s.path.push(s.p); if (s.g === 10) s.ten = [s.p, s.gd, s.gf]; };
  let lead = null, changes = 0, behind = { pts: 0 }, clinch = null;
  for (const day of [...new Set(ms.map(m => m.day))]) {
    ms.filter(m => m.day === day).forEach(m => { add(m.h, m.hg, m.ag); add(m.a, m.ag, m.hg); });
    const o = teams.slice().sort((a, b) => st[b].p - st[a].p || st[b].gd - st[a].gd || st[b].gf - st[a].gf);
    if (o[0] !== lead) { if (lead) changes++; lead = o[0]; }
    const gap = st[o[0]].p - st[champ].p; if (gap > behind.pts) behind = { pts: gap, day: iso(day), team: o[0], games: st[champ].g };
    // champions once nobody else can reach their points
    if (!clinch && teams.every(t => t === champ || st[t].p + 3 * (G - st[t].g) < st[champ].p)) clinch = { day: iso(day), left: G - st[champ].g };
  }
  // order after every club's own first 10 games
  const at10 = teams.slice().sort((a, b) => st[b].ten[0] - st[a].ten[0] || st[b].ten[1] - st[a].ten[1] || st[b].ten[2] - st[a].ten[2]);
  out.push({ season: S.season, games: G, table: T.slice(0, 5).map(r => [r.team, r.pts, r.gf - r.ga]), paths: T.slice(0, 3).map(r => st[r.team].path), changes, behind, clinch,
    at10: { team: at10[0], pts: st[at10[0]].ten[0], champPos: at10.indexOf(champ) + 1 } });
}
fs.writeFileSync(DATA('history_story.json'), JSON.stringify(out));
console.log(`history: ${out.length} seasons, ${out[0].season} to ${out[out.length - 1].season}`);
