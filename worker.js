'use strict';
/* 基准 Worker：绑定共享缓冲（SharedArrayBuffer），执行批量选区查询。 */
importScripts('query.js');

let engine = null, tEnd = 0;

onmessage = function (e) {
  const m = e.data;
  if (m.type === 'bind') {
    engine = createEngine({
      times: new Float64Array(m.times),
      temp: new Float64Array(m.temp),
      prefix: new Float64Array(m.prefix),
      gapStart: new Float64Array(m.gapStart),
      gapEnd: new Float64Array(m.gapEnd),
      plateaus: m.plateaus,
      pieces: m.pieces,
      gapThresh: m.gapThresh
    });
    tEnd = m.tEnd;
    postMessage({ type: 'bound' });
  } else if (m.type === 'run') {
    const rnd = mulberry32(m.seed);
    const t0 = performance.now();
    let acc = 0, miss = 0;
    for (let k = 0; k < m.count; k++) {
      const a = rnd() * (tEnd - m.win);
      const r = engine.query(a, a + m.win);
      acc += r.mean; miss += r.missing;
    }
    postMessage({ type: 'done', ms: performance.now() - t0, acc, miss });
  }
};
