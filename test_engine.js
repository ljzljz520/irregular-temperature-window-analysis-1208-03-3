'use strict';
/* Node 自检：查询引擎正确性 + 1200 万条样本上 10 万次选区查询的性能。 */
const { createEngine, mulberry32, lowerBound } = require('./query.js');

function buildPrefix(times, temp, thresh) {
  const n = times.length, P = new Float64Array(n);
  for (let k = 1; k < n; k++) {
    const dt = times[k] - times[k - 1];
    P[k] = P[k - 1] + (dt <= thresh ? 0.5 * (temp[k - 1] + temp[k]) * dt : 0);
  }
  return P;
}

// ---- 合成数据：平台 10°C [0,10]，斜坡 [10,12] 到 20°C，平台 20°C [12,22]；缺测 (5,6) ----
const THRESH = 0.5;
const pieces = [
  { t0: 0, t1: 10, T0: 10, T1: 10 },
  { t0: 10, t1: 12, T0: 10, T1: 20 },
  { t0: 12, t1: 22, T0: 20, T1: 20 }
];
const plateaus = [
  { t0: 0, t1: 10, T: 10 },
  { t0: 12, t1: 22, T: 20 }
];
function mkData() {
  const ts = [], vs = [];
  for (let k = 0; k <= 220; k++) {
    const t = k / 10;
    if (t > 5 && t < 6) continue; // 缺测 (5,6)
    ts.push(t);
    vs.push(t <= 10 ? 10 : t >= 12 ? 20 : 10 + (t - 10) * 5);
  }
  const times = Float64Array.from(ts), temp = Float64Array.from(vs);
  return {
    times, temp, prefix: buildPrefix(times, temp, THRESH),
    gapStart: Float64Array.of(5.0), gapEnd: Float64Array.of(6.0),
    plateaus, pieces, gapThresh: THRESH
  };
}

let fails = 0;
function check(name, got, want, tol) {
  const ok = Math.abs(got - want) <= tol;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: got ${got}, want ${want}`);
}

const eng = createEngine(mkData());

// 1. 平台内均值
check('平台内均值 [2,4]', eng.query(2, 4).mean, 10, 1e-12);
// 2. 跨缺测：覆盖 3 s，均值仍 10
{
  const r = eng.query(4, 8);
  check('跨缺测均值 [4,8]', r.mean, 10, 1e-12);
  check('跨缺测覆盖时长', r.covered, 3, 1e-12);
  check('跨缺测缺测时长', r.missing, 1, 1e-12);
  check('缺测列表长度', r.gaps.length, 1, 0);
}
// 3. 跨斜坡 [9,13]：解析 60/4 = 15
check('跨斜坡均值 [9,13]', eng.query(9, 13).mean, 15, 1e-9);
check('解析均值 [9,13]', eng.analyticMean(9, 13), 15, 1e-12);
// 4. 斜坡中点线性插值 [10.5,11.5]：均值 15
check('斜坡插值 [10.5,11.5]', eng.query(10.5, 11.5).mean, 15, 1e-9);
// 5. 全程 [0,22] 与解析一致
{
  const q = eng.query(0, 22);
  check('全程均值=解析均值', q.mean, eng.analyticMean(0, 22), 1e-9);
}
// 6. 平台时长统计
{
  const r = eng.query(8, 14);
  check('平台1选区内时长', r.plateaus[0].overlap, 2, 1e-12);
  check('平台2选区内时长', r.plateaus[1].overlap, 2, 1e-12);
}
// 7. 等温点插入不变性：往 [3,4] 插入 1000 个 10°C 点
{
  const a = 2, b = 9;
  const before = eng.query(a, b).mean;
  const d0 = mkData();
  const idx = lowerBound(d0.times, 3);
  const K = 1000, n0 = d0.times.length;
  const T2 = new Float64Array(n0 + K), V2 = new Float64Array(n0 + K);
  let i = 0, j = 0, c = 0;
  while (c < n0 + K) {
    const ins = 3 + (j + 0.5) / K;
    if (j < K && (i >= n0 || ins < d0.times[i])) { T2[c] = ins; V2[c] = 10; j++; }
    else { T2[c] = d0.times[i]; V2[c] = d0.temp[i]; i++; }
    c++;
  }
  const eng2 = createEngine({
    times: T2, temp: V2, prefix: buildPrefix(T2, V2, THRESH),
    gapStart: d0.gapStart, gapEnd: d0.gapEnd, plateaus, pieces, gapThresh: THRESH
  });
  const after = eng2.query(a, b).mean;
  check('插入1000等温点前后均值差', Math.abs(before - after), 0, 1e-12);
}
// 8. 选区完全落在缺测内 → 无数据
check('缺测内均值 NaN', isNaN(eng.query(5.2, 5.8).mean) ? 1 : 0, 1, 0);

// ---- 性能：1200 万条不等距样本，10 万次 5 s 选区查询（单线程）----
{
  const N = 12000000, TOTAL = 3040, WIN = 5, Q = 100000;
  const times = new Float64Array(N), temp = new Float64Array(N);
  const rnd = mulberry32(1);
  let t = 0;
  const meanDt = TOTAL / N;
  for (let k = 0; k < N; k++) {
    times[k] = t;
    temp[k] = 20 + (Math.floor(t / 500) % 6) * 4; // 阶梯平台
    t += meanDt * (0.2 + 1.6 * rnd());
  }
  const prefix = buildPrefix(times, temp, THRESH);
  const eng3 = createEngine({
    times, temp, prefix,
    gapStart: new Float64Array(0), gapEnd: new Float64Array(0),
    plateaus: [], pieces: [], gapThresh: THRESH
  });
  const t0 = process.hrtime.bigint();
  let acc = 0;
  const tEnd = times[N - 1];
  for (let q = 0; q < Q; q++) {
    const a = rnd() * (tEnd - WIN);
    acc += eng3.query(a, a + WIN).mean;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`PERF 单线程 ${Q} 次 ${WIN}s 选区查询（1200 万条）：${ms.toFixed(1)} ms，` +
              `均值 ${(ms * 1000 / Q).toFixed(2)} µs/次（校验和 ${acc.toFixed(1)}）` +
              ` — 4 线程折算约 ${(ms / 4).toFixed(0)} ms，限 900 ms`);
}

process.exit(fails ? 1 : 0);
