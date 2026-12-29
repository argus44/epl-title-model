/* EPL Title Model — rating fit + Monte Carlo season simulator.
 * Shared by the app (index.html) and the historical backtest (backtest.js).
 * Pure JS, no dependencies. Works in browsers and Node.
 *
 * Match object: { day: <int days since epoch>, h: <home team name>, a: <away team name>,
 *                 hg: <home goals>, ag: <away goals>, hx?: <home xG>, ax?: <away xG> }
 */
(function (root) {
  'use strict';

  const DEFAULTS = {
    halfLifeDays: 730,     // recency weighting (time decay); 730 chosen on 1994-2009 backtest
    lookbackSeasons: 1,    // how many previous PL seasons feed the ratings
    ridge: 6,              // shrinkage strength (pseudo-matches pulling ratings to their prior)
    promotedAttack: -0.25, // prior log-attack for promoted clubs (no PL data last season)
    promotedDefence: -0.25,// prior log-defence for promoted clubs
    xgWeight: 0,           // 0 = goals only; 1 = current-season xG only (where available)
    homeAdvOverride: null, // null = fitted; otherwise fixed log home advantage
    ratingSd: 0.10,        // per-simulation rating uncertainty (log scale, applied to attack & defence)
    sims: 10000,
    seed: 2627,
    adjust: {}             // manual per-team strength tweak (log scale, + = stronger)
  };

  // ---------- RNG ----------
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(rng) {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function poisson(rng, lam) {
    const L = Math.exp(-lam); let k = 0, p = 1;
    do { k++; p *= rng(); } while (p > L);
    return k - 1;
  }

  // ---------- Rating fit: weighted, ridge-penalised Poisson regression ----------
  // log E[home goals] = c + h + att[home] - def[away]
  // log E[away goals] = c     + att[away] - def[home]
  function fitRatings(matches, teams, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const asOf = o.asOfDay;                 // day of the forecast
    const priorTeams = o.priorTeams || null; // Set of clubs with PL data in the look-back window
    const idx = new Map(teams.map((t, i) => [t, i]));
    const n = teams.length;
    const att = new Float64Array(n), def = new Float64Array(n);
    const pa = new Float64Array(n), pd = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const promoted = priorTeams && !priorTeams.has(teams[i]);
      pa[i] = promoted ? o.promotedAttack : 0;
      pd[i] = promoted ? o.promotedDefence : 0;
      att[i] = pa[i]; def[i] = pd[i];
    }
    // Build design rows (only matches involving at least one tracked club)
    const rows = [];
    const lnHalf = Math.log(2) / o.halfLifeDays;
    for (const m of matches) {
      if (m.day > asOf) continue;
      const hi = idx.has(m.h) ? idx.get(m.h) : -1, ai = idx.has(m.a) ? idx.get(m.a) : -1;
      const w = Math.exp(-lnHalf * (asOf - m.day));
      if (w < 1e-4) continue;
      let yh = m.hg, ya = m.ag;
      if (o.xgWeight > 0 && m.hx != null && m.ax != null) {
        yh = (1 - o.xgWeight) * m.hg + o.xgWeight * m.hx;
        ya = (1 - o.xgWeight) * m.ag + o.xgWeight * m.ax;
      }
      rows.push({ hi, ai, yh, ya, w });
    }
    // Clubs outside the current league (e.g. relegated) get a fixed "promoted-level" rating
    const extAtt = o.promotedAttack, extDef = o.promotedDefence;
    const A = i => (i < 0 ? extAtt : att[i]), D = i => (i < 0 ? extDef : def[i]);
    let c = 0.3, h = o.homeAdvOverride == null ? 0.2 : o.homeAdvOverride;
    const lam = o.ridge;
    for (let it = 0; it < 40; it++) {
      // c and h
      let gc = 0, Hc = 0, gh = 0, Hh = 0;
      for (const r of rows) {
        const mh = Math.exp(c + h + A(r.hi) - D(r.ai)), ma = Math.exp(c + A(r.ai) - D(r.hi));
        gc += r.w * (r.yh - mh + r.ya - ma); Hc += r.w * (mh + ma);
        gh += r.w * (r.yh - mh); Hh += r.w * mh;
      }
      if (Hc > 0) c += gc / Hc;
      if (o.homeAdvOverride == null && Hh > 0) h += gh / Hh;
      // team parameters (Newton step per parameter, accumulated in one pass)
      const gA = new Float64Array(n), hA = new Float64Array(n), gD = new Float64Array(n), hD = new Float64Array(n);
      for (const r of rows) {
        const mh = Math.exp(c + h + A(r.hi) - D(r.ai)), ma = Math.exp(c + A(r.ai) - D(r.hi));
        if (r.hi >= 0) { gA[r.hi] += r.w * (r.yh - mh); hA[r.hi] += r.w * mh; gD[r.hi] -= r.w * (r.ya - ma); hD[r.hi] += r.w * ma; }
        if (r.ai >= 0) { gA[r.ai] += r.w * (r.ya - ma); hA[r.ai] += r.w * ma; gD[r.ai] -= r.w * (r.yh - mh); hD[r.ai] += r.w * mh; }
      }
      for (let i = 0; i < n; i++) {
        att[i] += 0.8 * (gA[i] - lam * (att[i] - pa[i])) / (hA[i] + lam);
        def[i] += 0.8 * (gD[i] - lam * (def[i] - pd[i])) / (hD[i] + lam);
      }
    }
    const out = {};
    teams.forEach((t, i) => { out[t] = { att: att[i], def: def[i] }; });
    return { ratings: out, base: c, home: h, nRows: rows.length };
  }

  // ---------- Table from played matches ----------
  function table(played, teams) {
    const T = {};
    for (const t of teams) T[t] = { team: t, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, xgf: 0, xga: 0, nx: 0 };
    for (const m of played) {
      const H = T[m.h], A = T[m.a];
      if (!H || !A) continue;
      H.p++; A.p++; H.gf += m.hg; H.ga += m.ag; A.gf += m.ag; A.ga += m.hg;
      if (m.hx != null) { H.xgf += m.hx; H.xga += m.ax; A.xgf += m.ax; A.xga += m.hx; H.nx++; A.nx++; }
      if (m.hg > m.ag) { H.w++; A.l++; H.pts += 3; }
      else if (m.hg < m.ag) { A.w++; H.l++; A.pts += 3; }
      else { H.d++; A.d++; H.pts++; A.pts++; }
    }
    return Object.values(T).sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || x.team.localeCompare(y.team));
  }

  // Remaining fixtures = every ordered (home, away) pair of a double round-robin not yet played
  function remainingFixtures(played, teams) {
    const done = new Set(played.map(m => m.h + '|' + m.a));
    const rem = [];
    for (const h of teams) for (const a of teams) if (h !== a && !done.has(h + '|' + a)) rem.push([h, a]);
    return rem;
  }

  // ---------- Monte Carlo ----------
  function simulate(played, teams, fit, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const rng = mulberry32(o.seed);
    const n = teams.length, idx = new Map(teams.map((t, i) => [t, i]));
    const base = table(played, teams);
    const P0 = new Int32Array(n), GD0 = new Int32Array(n), GF0 = new Int32Array(n);
    for (const r of base) { const i = idx.get(r.team); P0[i] = r.pts; GD0[i] = r.gf - r.ga; GF0[i] = r.gf; }
    // Pair order is fixed (team-pair order) so seeded results do not depend on the fixture calendar.
    const remPairs = remainingFixtures(played, teams);
    const rem = remPairs.map(([h, a]) => [idx.get(h), idx.get(a)]);
    // Optional calendar: { 'Home|Away': round }  -> per-round projections
    const roundOf = new Int32Array(rem.length).fill(-1);
    let nRounds = 0;
    if (o.fixtures) {
      const fx = new Map(o.fixtures.map(f => [f.h + '|' + f.a, f.round]));
      remPairs.forEach(([h, a], k) => { const r = fx.get(h + '|' + a); if (r != null) { roundOf[k] = r; nRounds = Math.max(nRounds, r); } });
    }
    // Optional what-if locks: { 'Home|Away': 'H' | 'D' | 'A' }
    const lock = new Int8Array(rem.length); // 0 none, 1 H, 2 D, 3 A
    if (o.locked) remPairs.forEach(([h, a], k) => { const v = o.locked[h + '|' + a]; if (v) lock[k] = v === 'H' ? 1 : v === 'D' ? 2 : 3; });
    const track = !!o.track;
    const outc = track ? new Int8Array(rem.length * o.sims) : null;   // 1 H, 2 D, 3 A per fixture per sim
    const champOf = track ? new Uint8Array(o.sims) : null;
    const roundPts = track && nRounds ? new Float64Array(n * (nRounds + 1)) : null;
    const att = new Float64Array(n), def = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const r = fit.ratings[teams[i]], adj = (o.adjust && o.adjust[teams[i]]) || 0;
      att[i] = r.att + adj / 2; def[i] = r.def + adj / 2;
    }
    const titles = new Float64Array(n), top4 = new Float64Array(n), releg = new Float64Array(n), ptsSum = new Float64Array(n);
    const posCount = Array.from({ length: n }, () => new Float64Array(n));
    const P = new Int32Array(n), GD = new Int32Array(n), GF = new Int32Array(n);
    const ea = new Float64Array(n), ed = new Float64Array(n), tie = new Float64Array(n);
    const order = Array.from({ length: n }, (_, i) => i);
    const winPts = []; // champion's points per sim (for distribution)
    for (let s = 0; s < o.sims; s++) {
      P.set(P0); GD.set(GD0); GF.set(GF0);
      for (let i = 0; i < n; i++) {
        ea[i] = att[i] + (o.ratingSd ? o.ratingSd * gauss(rng) : 0);
        ed[i] = def[i] + (o.ratingSd ? o.ratingSd * gauss(rng) : 0);
        tie[i] = rng();
      }
      for (let k = 0; k < rem.length; k++) {
        const hi = rem[k][0], ai = rem[k][1];
        const lh = Math.exp(fit.base + fit.home + ea[hi] - ed[ai]), la = Math.exp(fit.base + ea[ai] - ed[hi]);
        let gh = poisson(rng, lh), ga = poisson(rng, la);
        if (lock[k]) { // what-if: redraw the scoreline until it has the locked outcome
          const want = lock[k]; let tries = 0;
          while ((gh > ga ? 1 : gh === ga ? 2 : 3) !== want && tries++ < 200) { gh = poisson(rng, lh); ga = poisson(rng, la); }
          if ((gh > ga ? 1 : gh === ga ? 2 : 3) !== want) { gh = want === 1 ? 1 : want === 2 ? 1 : 0; ga = want === 3 ? 1 : want === 2 ? 1 : 0; }
        }
        if (track) {
          const oc = gh > ga ? 1 : gh === ga ? 2 : 3; outc[s * rem.length + k] = oc;
          if (roundPts && roundOf[k] >= 0) { const r = roundOf[k];
            roundPts[hi * (nRounds + 1) + r] += oc === 1 ? 3 : oc === 2 ? 1 : 0; roundPts[ai * (nRounds + 1) + r] += oc === 3 ? 3 : oc === 2 ? 1 : 0; }
        }
        GD[hi] += gh - ga; GD[ai] += ga - gh; GF[hi] += gh; GF[ai] += ga;
        if (gh > ga) P[hi] += 3; else if (gh < ga) P[ai] += 3; else { P[hi]++; P[ai]++; }
      }
      order.sort((x, y) => P[y] - P[x] || GD[y] - GD[x] || GF[y] - GF[x] || tie[y] - tie[x]);
      titles[order[0]]++;
      if (track) champOf[s] = order[0];
      winPts.push(P[order[0]]);
      for (let r = 0; r < n; r++) {
        const i = order[r]; posCount[i][r]++; ptsSum[i] += P[i];
        if (r < 4) top4[i]++;
        if (r >= n - 3) releg[i]++;
      }
    }
    const S = o.sims;
    const res = teams.map((t, i) => ({
      team: t, title: titles[i] / S, top4: top4[i] / S, releg: releg[i] / S, xPts: ptsSum[i] / S,
      pos: Array.from(posCount[i], v => v / S), att: att[i], def: def[i], net: att[i] + def[i]
    }));
    res.sort((x, y) => y.title - x.title || y.xPts - x.xPts);
    winPts.sort((a, b) => a - b);
    const out = { teams: res, remaining: rem.length, winPts: { p10: winPts[Math.floor(S * 0.1)], p50: winPts[Math.floor(S * 0.5)], p90: winPts[Math.floor(S * 0.9)] } };
    if (track) {
      // Per-fixture outcome shares and title probability conditional on each outcome, for every club
      out.fixtures = remPairs.map(([h, a], k) => {
        const cnt = [0, 0, 0], win = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
        for (let s2 = 0; s2 < S; s2++) { const oc = outc[s2 * rem.length + k] - 1; cnt[oc]++; win[oc][champOf[s2]]++; }
        const cond = {};
        teams.forEach((t, i) => { if (titles[i] / S >= 0.005) cond[t] = [0, 1, 2].map(j => cnt[j] ? win[j][i] / cnt[j] : null); });
        return { h, a, round: roundOf[k] >= 0 ? roundOf[k] : null, pH: cnt[0] / S, pD: cnt[1] / S, pA: cnt[2] / S, cond, locked: lock[k] ? 'HDA'[lock[k] - 1] : null,
          xgH: Math.exp(fit.base + fit.home + att[idx.get(h)] - def[idx.get(a)]), xgA: Math.exp(fit.base + att[idx.get(a)] - def[idx.get(h)]) };
      });
      if (roundPts) { // the first 100 simulated seasons in full: champion and cumulative points per round
        const Z = Math.min(100, S), R1 = nRounds + 1, paths = new Uint8Array(Z * n * R1);
        for (let z = 0; z < Z; z++) {
          for (let k = 0; k < rem.length; k++) { if (roundOf[k] < 0) continue; const oc = outc[z * rem.length + k], r = roundOf[k];
            paths[(z * n + rem[k][0]) * R1 + r] += oc === 1 ? 3 : oc === 2 ? 1 : 0; paths[(z * n + rem[k][1]) * R1 + r] += oc === 3 ? 3 : oc === 2 ? 1 : 0; }
          for (let i = 0; i < n; i++) { let c = P0[i]; for (let r = 0; r < R1; r++) { const q = (z * n + i) * R1 + r; c += paths[q]; paths[q] = c; } }
        }
        out.samples = { n: Z, rounds: nRounds, teams: teams.slice(), champ: Array.from(champOf.subarray(0, Z)), paths };
      }
      if (roundPts) out.roundPts = Object.fromEntries(teams.map((t, i) => [t, Array.from(roundPts.subarray(i * (nRounds + 1), (i + 1) * (nRounds + 1)), v => v / S)]));
    }
    return out;
  }

  // ---------- Convenience: forecast a season at a cut-off ----------
  // history: array of seasons [{season:'2025/26', matches:[...]}...] in chronological order
  // seasonIdx: which season; nPlayed: number of that season's matches (in date order) treated as played
  function forecast(history, seasonIdx, nPlayed, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const S = history[seasonIdx];
    const sorted = S.matches.slice().sort((x, y) => x.day - y.day);
    const played = sorted.slice(0, nPlayed);
    const teams = Array.from(new Set(sorted.flatMap(m => [m.h, m.a]))).sort();
    const prev = [];
    const priorTeams = new Set();
    for (let k = 1; k <= o.lookbackSeasons && seasonIdx - k >= 0; k++) {
      for (const m of history[seasonIdx - k].matches) { prev.push(m); if (k === 1) { priorTeams.add(m.h); priorTeams.add(m.a); } }
    }
    const asOfDay = played.length ? played[played.length - 1].day : sorted[0].day - 1;
    // xG blending only ever applies to the current season's matches
    const fitMatches = prev.map(m => ({ day: m.day, h: m.h, a: m.a, hg: m.hg, ag: m.ag })).concat(played);
    const fit = fitRatings(fitMatches, teams, Object.assign({}, o, { asOfDay, priorTeams: seasonIdx > 0 ? priorTeams : null }));
    const sim = simulate(played, teams, fit, o);
    return { fit, sim, played, teams, asOfDay };
  }

  const API = { DEFAULTS, fitRatings, table, remainingFixtures, simulate, forecast, mulberry32 };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.EPLModel = API;
})(typeof self !== 'undefined' ? self : this);
