// Simulation worker: keeps the page responsive while seasons are simulated.
importScripts('model.js', 'data.js');
self.onmessage = e => {
  const { id, opts } = e.data, D = self.EPL_DATA, CUR = D.seasons.length - 1;
  const t0 = Date.now();
  try {
    const f = self.EPLModel.forecast(D.seasons, CUR, D.seasons[CUR].matches.length, Object.assign({}, opts, { fixtures: D.fixtures, track: true }));
    self.postMessage({ id, f, ms: Date.now() - t0 });
  } catch (err) { self.postMessage({ id, error: String(err) }); }
};
