'use strict';
/* global createEngine, mulberry32, lowerBound, createNegativeIndex, generateExposureLog,
          negUpperBound, negLowerBound */

// ---------- 配置 ----------
const PLATEAU_DEF = [ // [温度 °C, 持续 s]，六段等温平台
  [20.00, 480], [35.50, 360], [28.25, 600],
  [42.75, 420], [31.00, 540], [25.60, 600]
];
const RAMP_LEN = 8;          // 平台间线性过渡时长 s
const TARGET_N = 12000000;   // 1200 万条不等距样本
const GAP_THRESH = 0.05;     // 采样间隔超过 50 ms 判为缺测
const N_GAPS = 48;           // 注入的缺测时段数
const OV_N = 4096;           // 全景 min/max 桶数
const BENCH_Q = 100000, BENCH_WIN = 5, BENCH_LIMIT = 900, BENCH_WORKERS = 4;
const Y_MIN = 16, Y_MAX = 46;

// 底片卷：两台相机共 200 万份曝光记录，平均单帧 8 s，与温度曲线同时域
const NEG_TOTAL = 2000000;
const NEG_PER_CAM = NEG_TOTAL / 2;
const NEG_MEAN = 8, NEG_JITTER = 0.55, NEG_SKEW = 0.37;
const NEG_BENCH_QPS = 30, NEG_BENCH_SEC = 20, NEG_BENCH_WORKERS = 2, NEG_P95_LIMIT = 55;

const SAB_OK = typeof SharedArrayBuffer !== 'undefined' &&
               typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
function makeF64(len) {
  return new Float64Array(SAB_OK ? new SharedArrayBuffer(len * 8) : new ArrayBuffer(len * 8));
}

// ---------- 状态 ----------
let times = null, temp = null, prefix = null, n = 0;
let gapS = null, gapE = null, ngap = 0;
let plateaus = [], pieces = [], total = 0;
let engine = null;
let ovMin = null, ovMax = null, ovDt = 0;
let view = { t0: 0, t1: 1 };
let sel = null;              // 当前框选 {a,b}，只保留当前框
let workers = null;
let negCams = [], negIndex = null, negTotal = 0; // 底片卷与索引
let lastNeg = null;          // 当前框的领取结果（含打包数据）

const $ = id => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d');
let cssW = 0, cssH = 0, dpr = 1;

const tick = () => new Promise(r => setTimeout(r, 0));
const fmtT = t => t.toFixed(3);

function logLine(s, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = s;
  const el = $('log');
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}
function setStatus(s) { $('status').textContent = s; }

// ---------- 数据生成 ----------
function buildPieces() {
  plateaus = []; pieces = [];
  let t = 0;
  for (let i = 0; i < PLATEAU_DEF.length; i++) {
    const T = PLATEAU_DEF[i][0], d = PLATEAU_DEF[i][1];
    plateaus.push({ t0: t, t1: t + d, T });
    pieces.push({ t0: t, t1: t + d, T0: T, T1: T });
    t += d;
    if (i < PLATEAU_DEF.length - 1) {
      const T2 = PLATEAU_DEF[i + 1][0];
      pieces.push({ t0: t, t1: t + RAMP_LEN, T0: T, T1: T2 });
      t += RAMP_LEN;
    }
  }
  total = t;
}

function tempAtWalk(t, st) {
  while (st.i < pieces.length - 1 && t > pieces[st.i].t1) st.i++;
  const pc = pieces[st.i];
  if (t <= pc.t0) return pc.T0;
  if (t >= pc.t1) return pc.T1;
  return pc.T0 + (pc.T1 - pc.T0) * (t - pc.t0) / (pc.t1 - pc.t0);
}

function generateData() {
  buildPieces();
  const rnd = mulberry32(20261208);

  // 缺测窗口：0.6~3.0 s，彼此间隔 >= 10 s
  const gs = [], ge = [];
  let guard = 0;
  while (gs.length < N_GAPS && guard++ < 20000) {
    const s = 60 + rnd() * (total - 120), e = s + 0.6 + rnd() * 2.4;
    let ok = true;
    for (let k = 0; k < gs.length; k++) {
      if (s < ge[k] + 10 && e > gs[k] - 10) { ok = false; break; }
    }
    if (ok) { gs.push(s); ge.push(e); }
  }
  const ord = gs.map((_, i) => i).sort((a, b) => gs[a] - gs[b]);
  const gS = ord.map(i => gs[i]), gE = ord.map(i => ge[i]);

  // 不等距采样时刻：均值 total/12M，抖动 0.2~1.8 倍
  const meanDt = total / TARGET_N;
  const cap = TARGET_N + 300000;
  const T = new Float64Array(cap), V = new Float64Array(cap);
  const rgs = [], rge = [];
  let count = 0, t = 0, gi = 0;
  const st = { i: 0 };
  while (t < total) {
    while (gi < gS.length && t >= gS[gi] && t < gE[gi]) {
      if (count > 0) { rgs.push(T[count - 1]); rge.push(gE[gi]); }
      t = gE[gi];
    }
    if (gi < gS.length && t >= gE[gi]) gi++;
    T[count] = t; V[count] = tempAtWalk(t, st); count++;
    t += meanDt * (0.2 + 1.6 * rnd());
  }
  n = count;
  times = makeF64(n); temp = makeF64(n); prefix = makeF64(n);
  times.set(T.subarray(0, n)); temp.set(V.subarray(0, n));
  buildPrefix();
  ngap = rgs.length;
  gapS = makeF64(ngap); gapE = makeF64(ngap);
  for (let k = 0; k < ngap; k++) { gapS[k] = rgs[k]; gapE[k] = rge[k]; }
  engine = createEngine({
    times, temp, prefix, gapStart: gapS, gapEnd: gapE,
    plateaus, pieces, gapThresh: GAP_THRESH
  });
  buildOverview();
}

// ---------- 底片卷生成 ----------
function generateNegatives() {
  negCams = generateExposureLog({
    ids: ['CAM-A', 'CAM-B'], perCamera: NEG_PER_CAM,
    meanDuration: NEG_MEAN, jitter: NEG_JITTER, start: 0, clockSkew: NEG_SKEW,
    seed: 20261208
  });
  negIndex = createNegativeIndex(negCams);
  negTotal = negCams.reduce((s, c) => s + c.open.length, 0);
}

function buildPrefix() {
  prefix[0] = 0;
  for (let k = 1; k < n; k++) {
    const dt = times[k] - times[k - 1];
    prefix[k] = prefix[k - 1] + (dt <= GAP_THRESH ? 0.5 * (temp[k - 1] + temp[k]) * dt : 0);
  }
}

function buildOverview() {
  ovDt = total / OV_N;
  ovMin = new Float64Array(OV_N).fill(Infinity);
  ovMax = new Float64Array(OV_N).fill(-Infinity);
  for (let k = 0; k < n; k++) {
    let b = (times[k] / ovDt) | 0;
    if (b >= OV_N) b = OV_N - 1;
    const v = temp[k];
    if (v < ovMin[b]) ovMin[b] = v;
    if (v > ovMax[b]) ovMax[b] = v;
  }
}

// ---------- 渲染 ----------
const xToT = x => view.t0 + (x / cssW) * (view.t1 - view.t0);
const tToX = t => ((t - view.t0) / (view.t1 - view.t0)) * cssW;
const vToY = v => cssH - ((v - Y_MIN) / (Y_MAX - Y_MIN)) * cssH;

function niceStep(range, target) {
  const raw = range / target, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / mag;
  return m >= 5 ? 5 * mag : m >= 2 ? 2 * mag : mag;
}

function draw() {
  if (!engine) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, cssW, cssH);

  // 网格
  ctx.strokeStyle = '#21262d'; ctx.fillStyle = '#8b949e';
  ctx.font = '11px ui-monospace, monospace'; ctx.lineWidth = 1;
  for (let v = 20; v <= 45; v += 5) {
    const y = vToY(v);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cssW, y); ctx.stroke();
    ctx.fillText(v + '°C', 4, y - 3);
  }
  const step = niceStep(view.t1 - view.t0, 8);
  const dec = step < 1 ? 2 : step < 10 ? 1 : 0;
  for (let t = Math.ceil(view.t0 / step) * step; t <= view.t1; t += step) {
    const x = tToX(t);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, cssH); ctx.stroke();
    ctx.fillText(t.toFixed(dec) + 's', x + 3, cssH - 5);
  }

  // 缺测时段（红色竖带）
  ctx.fillStyle = 'rgba(248,81,73,0.18)';
  for (let k = 0; k < ngap; k++) {
    if (gapE[k] < view.t0 || gapS[k] > view.t1) continue;
    const x0 = Math.max(0, tToX(gapS[k])), x1 = Math.min(cssW, tToX(gapE[k]));
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), cssH);
  }

  // 平台边界与标注
  ctx.strokeStyle = '#30363d'; ctx.setLineDash([4, 4]);
  ctx.fillStyle = '#c9d1d9';
  for (const p of plateaus) {
    if (p.t1 < view.t0 || p.t0 > view.t1) continue;
    ctx.beginPath(); ctx.moveTo(tToX(p.t0), 0); ctx.lineTo(tToX(p.t0), cssH); ctx.stroke();
    ctx.fillText(p.T.toFixed(2) + '°C · ' + (p.t1 - p.t0) + 's',
      Math.max(4, Math.min(cssW - 110, tToX((p.t0 + p.t1) / 2) - 50)), 13);
  }
  ctx.setLineDash([]);

  // 曲线：按列 min/max
  const i0 = lowerBound(times, view.t0), i1 = lowerBound(times, view.t1);
  ctx.fillStyle = '#58a6ff';
  if (i1 - i0 > cssW * 4) {
    const k0 = Math.max(0, Math.floor(view.t0 / ovDt)), k1 = Math.min(OV_N - 1, Math.ceil(view.t1 / ovDt));
    for (let k = k0; k <= k1; k++) {
      const x = tToX((k + 0.5) * ovDt);
      ctx.fillRect(x, vToY(ovMax[k]), 1.4, Math.max(1, vToY(ovMin[k]) - vToY(ovMax[k])));
    }
  } else {
    for (let x = 0; x < cssW; x++) {
      const ia = lowerBound(times, xToT(x)), ib = lowerBound(times, xToT(x + 1));
      if (ib <= ia) continue;
      let mn = Infinity, mx = -Infinity;
      for (let k = ia; k < ib; k++) { const v = temp[k]; if (v < mn) mn = v; if (v > mx) mx = v; }
      ctx.fillRect(x, vToY(mx), 1, Math.max(1, vToY(mn) - vToY(mx)));
    }
  }

  // 当前框选（只画当前框）
  if (sel && sel.b > sel.a) {
    const x0 = tToX(sel.a), x1 = tToX(sel.b);
    ctx.fillStyle = 'rgba(88,166,255,0.15)';
    ctx.fillRect(x0, 0, x1 - x0, cssH);
    ctx.strokeStyle = '#58a6ff';
    ctx.strokeRect(x0, 0, x1 - x0, cssH);
    ctx.fillStyle = '#dbeafe';
    ctx.fillText((sel.b - sel.a).toFixed(3) + ' s', Math.min(cssW - 70, x0 + 4), 26);
  }

  drawNegativeBars();
}

/* 底片覆盖条：画布底部两条（CAM-A 上、CAM-B 下），亮色 = 本次交付，虚线 = 贴边留卷。 */
function drawNegativeBars() {
  if (!negIndex) return;
  const BAR_H = 9, GAP = 3, BOTTOM = cssH - 16;
  const bands = [
    { y: BOTTOM - BAR_H * 2 - GAP, color: '#d2a8ff', cam: 'CAM-A' },
    { y: BOTTOM - BAR_H, color: '#79c0ff', cam: 'CAM-B' }
  ];
  for (const band of bands) {
    const cam = negCams.find(c => c.id === band.cam);
    if (!cam) continue;
    // close > view.t0 且 open < view.t1；帧长有抖动，必须用二分而不是平均帧长估算
    const k0 = negUpperBound(cam.close, view.t0);
    const k1 = negLowerBound(cam.open, view.t1);
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = band.color;
    for (let k = k0; k < k1; k++) {
      const xa = Math.max(0, tToX(cam.open[k]));
      const xb = Math.min(cssW, tToX(cam.close[k]));
      if (xb - xa >= 0.6) ctx.fillRect(xa, band.y, xb - xa - 0.4, BAR_H);
    }
    ctx.globalAlpha = 1;

    if (lastNeg) {
      for (const g of lastNeg.groups) {
        if (g.id !== band.cam) continue;
        ctx.fillStyle = '#f0f6fc';
        for (let j = 0; j < g.count; j++) {
          const o = g.data[j * 3], c = g.data[j * 3 + 1];
          const xa = Math.max(0, tToX(o)), xb = Math.min(cssW, tToX(c));
          ctx.fillRect(xa, band.y, Math.max(1, xb - xa), BAR_H);
        }
      }
      // 贴边留卷帧：在选区边界处画短虚线标记
      ctx.setLineDash([2, 2]);
      for (const k of lastNeg.kept) {
        if (k.camera !== band.cam) continue;
        const x = Math.max(0, Math.min(cssW, tToX(k.side === 'start' ? k.close : k.open)));
        ctx.strokeStyle = band.color;
        ctx.beginPath(); ctx.moveTo(x, band.y - 2); ctx.lineTo(x, band.y + BAR_H + 2); ctx.stroke();
      }
      ctx.setLineDash([]);
    }
  }
  ctx.fillStyle = '#8b949e';
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText('底片 CAM-A', 4, BOTTOM - BAR_H * 2 - GAP - 3);
  ctx.fillText('底片 CAM-B', 4, BOTTOM - 3);
}

function clampView() {
  const MINW = 0.02;
  if (view.t1 - view.t0 < MINW) {
    const c = (view.t0 + view.t1) / 2;
    view.t0 = c - MINW / 2; view.t1 = c + MINW / 2;
  }
  if (view.t0 < 0) { view.t1 -= view.t0; view.t0 = 0; }
  if (view.t1 > total) { view.t0 -= (view.t1 - total); view.t1 = total; }
  if (view.t0 < 0) view.t0 = 0;
}

function resize() {
  const r = cv.parentElement.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  cssW = Math.max(60, r.width); cssH = 430;
  cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
  cv.style.width = cssW + 'px'; cv.style.height = cssH + 'px';
  draw();
}

// ---------- 选区统计 ----------
function row(k, v) { return '<div class="r"><span>' + k + '</span><b>' + v + '</b></div>'; }

function updateStats() {
  const el = $('stats');
  if (!sel || sel.b - sel.a <= 0) {
    el.innerHTML = '<span class="dim">左键拖选时间区间（如 5 s）即可读取；连续拖选时仅显示当前框。</span>';
    return;
  }
  const t0 = performance.now();
  const r = engine.query(sel.a, sel.b);
  const us = (performance.now() - t0) * 1000;
  let h = '';
  h += row('区间', '[' + fmtT(r.a) + ', ' + fmtT(r.b) + '] s');
  h += row('宽度', r.width.toFixed(3) + ' s');
  h += row('均值', isNaN(r.mean) ? '无数据' : r.mean.toFixed(6) + ' °C');
  h += row('覆盖 / 缺测', r.covered.toFixed(3) + ' / ' + r.missing.toFixed(3) + ' s');
  h += '<div class="sub">等温平台（选区内 / 总时长）</div>';
  let any = false;
  for (const p of r.plateaus) {
    if (p.overlap <= 0) continue;
    any = true;
    h += row(p.T.toFixed(2) + ' °C', p.overlap.toFixed(3) + ' / ' + (p.t1 - p.t0).toFixed(0) + ' s');
  }
  if (!any) h += '<div class="dim">（选区不在任何平台内）</div>';
  h += '<div class="sub">缺测时段</div>';
  if (r.gaps.length === 0) h += '<div class="dim">（无）</div>';
  for (const g of r.gaps) h += row('[' + fmtT(g[0]) + ', ' + fmtT(g[1]) + ']', (g[1] - g[0]).toFixed(3) + ' s');
  h += row('查询耗时', us.toFixed(1) + ' µs');
  el.innerHTML = h;
}

function renderLegend() {
  let h = '';
  plateaus.forEach((p, i) => {
    h += '<div>P' + (i + 1) + '　' + p.T.toFixed(2) + ' °C · ' + (p.t1 - p.t0).toFixed(0) +
         ' s · [' + p.t0.toFixed(0) + ', ' + p.t1.toFixed(0) + ']</div>';
  });
  $('legend').innerHTML = h;
}

// ---------- 底片调取 ----------
function updateNegatives() {
  const el = $('negSummary');
  if (!negIndex || !sel || sel.b - sel.a <= 0) {
    lastNeg = null;
    el.innerHTML = '<span class="dim">框选温升时段后自动检索；红色底片条为本次交付，虚线为贴边留卷。</span>';
    return;
  }
  const t0 = performance.now();
  const packed = negIndex.queryPacked(sel.a, sel.b);
  const kept = negIndex.borders(sel.a, sel.b);
  const us = (performance.now() - t0) * 1000;
  let count = 0;
  for (const g of packed.groups) count += g.count;
  lastNeg = {
    a: sel.a, b: sel.b, groups: packed.groups,
    kept, count, us
  };
  let h = '';
  h += row('领取区间', '[' + fmtT(sel.a) + ', ' + fmtT(sel.b) + '] s');
  h += row('交付底片', count + ' 张（两台相机各计）');
  for (const g of packed.groups) {
    h += row('　' + g.id, g.count + ' 张');
  }
  h += row('贴边留卷', kept.length + ' 张');
  h += row('检索耗时', us.toFixed(1) + ' µs');
  h += '<div class="sub"><button id="btnOpenSheet">打开领取页</button></div>';
  el.innerHTML = h;
  $('btnOpenSheet').onclick = openSheet;
}

function negCard(camId, j, g) {
  const o = g.data[j * 3], c = g.data[j * 3 + 1], ov = g.data[j * 3 + 2];
  const frame = g.firstFrame + j;
  let h = '<div class="negCard">';
  h += '<span class="fn">' + camId + ' #' + frame + '</span>';
  h += '<span><span class="k">开启</span><span class="v">' + o.toFixed(3) + ' s</span></span>';
  h += '<span><span class="k">闭合</span><span class="v">' + c.toFixed(3) + ' s</span></span>';
  h += '<span class="ov">∩ ' + ov.toFixed(3) + ' s</span>';
  h += '</div>';
  return h;
}

/* 交付的每张底片都列出，便于逐张回看开闭时刻；用双列网格压缩高度。 */
function openSheet() {
  if (!lastNeg) return;
  $('sheetSel').textContent = '选区 [' + fmtT(lastNeg.a) + ', ' + fmtT(lastNeg.b) + '] s · ' +
                              lastNeg.count + ' 张交付 · ' + lastNeg.kept.length + ' 张贴边留卷';
  let h = '<div class="meta">每张底片附回原曝光开闭时刻（半开区间 [开启, 闭合)）；' +
          '两台相机分别出片，同号帧各自独立。</div>';
  for (const g of lastNeg.groups) {
    h += '<div class="camBlock"><div class="camTitle">' + g.id + ' — 交付 ' + g.count + ' 张</div>';
    if (g.count === 0) {
      h += '<div class="dim">（无与选区重叠的曝光）</div>';
    } else {
      h += '<div class="negGrid">';
      for (let j = 0; j < g.count; j++) h += negCard(g.id, j, g);
      h += '</div>';
    }
    const keptHere = lastNeg.kept.filter(k => k.camera === g.id);
    if (keptHere.length) {
      h += '<div class="kept"><span class="fn">留在原卷</span>';
      for (const k of keptHere) {
        h += ' · #' + k.frame + ' [' + k.open.toFixed(3) + ', ' + k.close.toFixed(3) + ')' +
             (k.side === 'start' ? '（闭合于选区起点）' : '（开启于选区终点）');
      }
      h += '</div>';
    }
    h += '</div>';
  }
  $('sheetBody').innerHTML = h;
  $('sheetMask').hidden = false;
}

function closeSheet() { $('sheetMask').hidden = true; }

// ---------- 交互 ----------
let drag = null;
cv.addEventListener('contextmenu', e => e.preventDefault());
cv.addEventListener('pointerdown', e => {
  cv.setPointerCapture(e.pointerId);
  if (e.button === 1 || e.button === 2 || e.shiftKey) {
    drag = { mode: 'pan', x0: e.offsetX, vt0: view.t0, vt1: view.t1 };
  } else {
    const t = xToT(e.offsetX);
    drag = { mode: 'sel', a: t, b: t };
    sel = null;
    draw(); updateStats(); updateNegatives();
  }
});
cv.addEventListener('pointermove', e => {
  if (!drag) return;
  if (drag.mode === 'pan') {
    const dt = (drag.x0 - e.offsetX) / cssW * (drag.vt1 - drag.vt0);
    view.t0 = drag.vt0 + dt; view.t1 = drag.vt1 + dt;
    clampView(); draw();
  } else {
    drag.b = xToT(e.offsetX);
    sel = { a: Math.min(drag.a, drag.b), b: Math.max(drag.a, drag.b) };
    draw(); updateStats(); updateNegatives(); // 连续拖选：只刷新当前框结果
  }
});
cv.addEventListener('pointerup', () => {
  if (drag && drag.mode === 'sel' && sel && sel.b - sel.a < 1e-9) sel = null;
  drag = null;
  draw(); updateStats(); updateNegatives();
});
cv.addEventListener('dblclick', resetView);
cv.addEventListener('wheel', e => {
  e.preventDefault();
  const f = e.deltaY > 0 ? 1.25 : 0.8;
  const t = xToT(e.offsetX);
  view.t0 = t - (t - view.t0) * f;
  view.t1 = t + (view.t1 - t) * f;
  clampView(); draw();
}, { passive: false });

function resetView() { view = { t0: 0, t1: total }; draw(); }

// ---------- 测试 1：等温点插入不变性 ----------
function insertTest() {
  if (!engine) return;
  const p = plateaus[2]; // 28.25 °C 平台
  let w0 = p.t0 + (p.t1 - p.t0) / 2 - 0.5;
  for (;;) { // 避开缺测时段
    let bad = false;
    for (let k = 0; k < ngap; k++) {
      if (gapE[k] > w0 - 2.5 && gapS[k] < w0 + 3.5) { w0 = gapE[k] + 3; bad = true; break; }
    }
    if (!bad) break;
  }
  const w1 = w0 + 1, a = w0 - 2, b = w1 + 2; // 5 s 选区
  const before = engine.query(a, b);

  const K = 5000;
  const ins = new Float64Array(K);
  for (let k = 0; k < K; k++) ins[k] = w0 + (k + 0.5) / K;
  const T2 = makeF64(n + K), V2 = makeF64(n + K);
  let i = 0, j = 0, c = 0; // 归并保持有序
  while (c < n + K) {
    if (j < K && (i >= n || ins[j] < times[i])) { T2[c] = ins[j]; V2[c] = p.T; j++; }
    else { T2[c] = times[i]; V2[c] = temp[i]; i++; }
    c++;
  }
  times = T2; temp = V2; prefix = makeF64(n + K); n += K;
  buildPrefix(); buildOverview();
  engine = createEngine({
    times, temp, prefix, gapStart: gapS, gapEnd: gapE,
    plateaus, pieces, gapThresh: GAP_THRESH
  });

  const after = engine.query(a, b);
  const d = Math.abs(before.mean - after.mean);
  const sameDur = before.plateaus.every((x, k) => x.overlap === after.plateaus[k].overlap);
  logLine('等温点插入测试：在平台 P3（' + p.T.toFixed(2) + ' °C）的 [' + w0.toFixed(3) + ', ' + w1.toFixed(3) + '] s 内插入 ' + K + ' 个等温点');
  logLine('  选区 [' + a.toFixed(3) + ', ' + b.toFixed(3) + '] s 均值：插入前 ' + before.mean.toFixed(9) +
          ' → 插入后 ' + after.mean.toFixed(9) + ' °C，差 ' + d.toExponential(2) + ' °C');
  logLine('  平台时长不变：' + (sameDur ? '是' : '否') + '；均值不变：' + (d < 1e-9 ? '是' : '否') +
          '；当前样本 ' + n.toLocaleString() + ' 条', d < 1e-9 && sameDur ? 'ok' : 'bad');
  setStatus(statusText());
  draw();
}

// ---------- 测试 2：六平台精度校验 ----------
function accuracyTest() {
  if (!engine) return;
  logLine('六平台精度校验（限差 0.002 °C）：');
  let maxErr = 0;
  plateaus.forEach((p, i) => {
    const m = engine.query(p.t0 + 1, p.t1 - 1).mean;
    const e = Math.abs(m - p.T);
    if (e > maxErr) maxErr = e;
    logLine('  P' + (i + 1) + ' ' + p.T.toFixed(2) + ' °C · ' + (p.t1 - p.t0).toFixed(0) +
            ' s：测得 ' + m.toFixed(6) + ' °C，误差 ' + e.toExponential(2) + ' °C');
  });
  const a = plateaus[0].t0, b = plateaus[plateaus.length - 1].t1;
  const q = engine.query(a, b);
  const exp = engine.analyticMean(a, b);
  const e = Math.abs(q.mean - exp);
  if (e > maxErr) maxErr = e;
  let dw = 0, dd = 0;
  for (const p of plateaus) { dw += p.T * (p.t1 - p.t0); dd += p.t1 - p.t0; }
  logLine('  全程 [' + a.toFixed(0) + ', ' + b.toFixed(0) + '] s：测得 ' + q.mean.toFixed(6) +
          ' °C，按时长解析 ' + exp.toFixed(6) + ' °C（纯平台时长加权 ' + (dw / dd).toFixed(6) +
          ' °C），误差 ' + e.toExponential(2) + ' °C');
  logLine('  最大误差 ' + maxErr.toExponential(2) + ' °C — ' +
          (maxErr <= 0.002 ? '通过（≤ 0.002 °C）' : '超出 0.002 °C'), maxErr <= 0.002 ? 'ok' : 'bad');
}

// ---------- 基准：10 万次选区查询 ----------
function bindWorkers() {
  return new Promise(res => {
    if (!workers) { res(); return; }
    let ready = 0;
    const h = e => {
      if (e.data.type === 'bound' && ++ready === workers.length) {
        workers.forEach(w => w.removeEventListener('message', h));
        res();
      }
    };
    workers.forEach(w => {
      w.addEventListener('message', h);
      w.postMessage({
        type: 'bind',
        times: times.buffer, temp: temp.buffer, prefix: prefix.buffer,
        gapStart: gapS.buffer, gapEnd: gapE.buffer,
        plateaus, pieces, gapThresh: GAP_THRESH, tEnd: times[n - 1]
      });
    });
  });
}

function ensureWorkers() {
  return new Promise(res => {
    if (workers) { res(); return; }
    workers = [];
    for (let k = 0; k < BENCH_WORKERS; k++) workers.push(new Worker('worker.js'));
    bindWorkers().then(res);
  });
}

async function runBenchmark() {
  if (!engine) return;
  const btn = $('btnBench');
  btn.disabled = true;
  try {
    if (SAB_OK) {
      await ensureWorkers();
      await bindWorkers(); // 数据可能被插入测试替换，重新绑定
      const per = Math.ceil(BENCH_Q / BENCH_WORKERS);
      const t0 = performance.now();
      const results = await Promise.all(workers.map((w, k) => new Promise(res => {
        const h = e => {
          if (e.data.type === 'done') { w.removeEventListener('message', h); res(e.data); }
        };
        w.addEventListener('message', h);
        w.postMessage({ type: 'run', seed: 9000 + k, count: per, win: BENCH_WIN });
      })));
      const wall = performance.now() - t0;
      const inner = results.reduce((s, r) => s + r.ms, 0);
      const q = per * BENCH_WORKERS;
      logLine('基准：' + q.toLocaleString() + ' 次 ' + BENCH_WIN + ' s 选区查询 / ' + BENCH_WORKERS +
              ' 线程（四核，SharedArrayBuffer 共享 ' + n.toLocaleString() + ' 条样本）');
      logLine('  整批墙钟 ' + wall.toFixed(1) + ' ms（限 ' + BENCH_LIMIT + ' ms）— ' +
              (wall <= BENCH_LIMIT ? '通过' : '超限') + '；线程内合计 ' + inner.toFixed(1) +
              ' ms，均值 ' + (inner * 1000 / q).toFixed(2) + ' µs/次', wall <= BENCH_LIMIT ? 'ok' : 'bad');
    } else {
      const rnd = mulberry32(424242);
      const tEnd = times[n - 1];
      const t0 = performance.now();
      let acc = 0;
      for (let k = 0; k < BENCH_Q; k++) {
        const a = rnd() * (tEnd - BENCH_WIN);
        acc += engine.query(a, a + BENCH_WIN).mean;
      }
      const wall = performance.now() - t0;
      logLine('基准：' + BENCH_Q.toLocaleString() + ' 次 ' + BENCH_WIN + ' s 选区查询 / 单线程' +
              '（页面未跨域隔离，请用 serve.py 启动以启用 4 线程）');
      logLine('  整批 ' + wall.toFixed(1) + ' ms（限 ' + BENCH_LIMIT + ' ms）— ' +
              (wall <= BENCH_LIMIT ? '通过' : '超限') + '，均值 ' + (wall * 1000 / BENCH_Q).toFixed(2) +
              ' µs/次（校验和 ' + acc.toFixed(3) + '）', wall <= BENCH_LIMIT ? 'ok' : 'bad');
    }
  } finally {
    btn.disabled = false;
  }
}

// ---------- 底片交付自检 ----------
function negCheck() {
  if (!negIndex) return;
  const key = f => f.camera + '#' + f.frame + '@' + f.open.toFixed(4) + '-' + f.close.toFixed(4);
  const brute = (a, b) => {
    const out = [];
    for (const c of negCams) {
      for (let k = 0; k < c.open.length; k++) {
        if (c.open[k] < b && c.close[k] > a) out.push({ camera: c.id, frame: c.firstFrame + k,
          open: c.open[k], close: c.close[k] });
      }
    }
    return out;
  };
  // 小卷边界用例
  const small = createNegativeIndex([{
    id: 'CAM-A', firstFrame: 1,
    open: Float64Array.of(0, 1, 2, 3), close: Float64Array.of(1, 2, 3, 4)
  }]);
  const ids = r => r.frames.map(f => f.frame).join(',');
  const cases = [
    ['[0.5,1.5] 交帧 1,2', ids(small.query(0.5, 1.5)) === '1,2'],
    ['[1.7,3.1] 跨起点交帧 2,3,4', ids(small.query(1.7, 3.1)) === '2,3,4'],
    ['[1.0,3.0] 贴边帧 1、4 留卷', ids(small.query(1.0, 3.0)) === '2,3'],
    ['贴边清单 = 1(起点) + 4(终点)', small.borders(1.0, 3.0).map(f => f.frame + f.side[0]).join(',') === '1s,4e']
  ];
  // 双相机同号帧不顶替
  const dual = createNegativeIndex([
    { id: 'CAM-A', firstFrame: 1, open: Float64Array.of(0, 2), close: Float64Array.of(2, 4) },
    { id: 'CAM-B', firstFrame: 1, open: Float64Array.of(0.5, 2.5), close: Float64Array.of(2.5, 4.5) }
  ]);
  cases.push(['同号帧 A#2、B#2 各自交付',
    dual.query(2.55, 2.65).frames.map(f => f.camera + '#' + f.frame).sort().join(',') === 'CAM-A#2,CAM-B#2']);
  // 200 万条卷上随机窗口与暴力法一致
  const rnd = mulberry32(77);
  let mismatch = 0;
  for (let k = 0; k < 12; k++) {
    const w = 0.5 + rnd() * 30, a = rnd() * (negTotal - w), b = a + w;
    const got = negIndex.query(a, b).frames.map(key).sort().join('|');
    const want = brute(a, b).map(key).sort().join('|');
    if (got !== want) mismatch++;
  }
  cases.push(['200 万条卷 12 个随机窗口与暴力法一致', mismatch === 0]);
  let allOk = true;
  logLine('底片交付自检（两台相机，共 ' + negTotal.toLocaleString() + ' 份曝光）：');
  for (const [name, ok] of cases) {
    if (!ok) allOk = false;
    logLine('  ' + (ok ? '通过' : '失败') + ' — ' + name, ok ? 'ok' : 'bad');
  }
  logLine('  自检结果：' + (allOk ? '全部通过' : '存在失败项'), allOk ? 'ok' : 'bad');
}

// ---------- 页内基准：30 次/秒 × 2 线程，端到端 P95 ----------
async function runNegBenchmark() {
  if (!negIndex) return;
  const btn = $('btnNegBench');
  btn.disabled = true;
  try {
    if (!SAB_OK) {
      logLine('底片检索基准需要跨域隔离（SharedArrayBuffer 共享 200 万份曝光）；' +
              '请用 python3 serve.py 启动后重试。', 'bad');
      return;
    }
    logLine('底片检索基准：' + NEG_BENCH_QPS + ' 次/秒 × ' + NEG_BENCH_SEC + ' s / ' +
            NEG_BENCH_WORKERS + ' 线程（二核目标），端到端 P95 限 ' + NEG_P95_LIMIT + ' ms。');

    const cams = negCams.map(c => {
      const open = new Float64Array(new SharedArrayBuffer(c.open.length * 8));
      const close = new Float64Array(new SharedArrayBuffer(c.close.length * 8));
      open.set(c.open); close.set(c.close);
      return { id: c.id, open, close };
    });

    const workers = [];
    let readyCount = 0;
    await new Promise(res => {
      for (let i = 0; i < NEG_BENCH_WORKERS; i++) {
        const w = new Worker('negworker.js');
        const onReady = e => {
          if (e.data.type !== 'ready') return;
          w.removeEventListener('message', onReady);
          if (++readyCount === NEG_BENCH_WORKERS) res();
        };
        w.addEventListener('message', onReady);
        w.postMessage({
          type: 'bind', ids: cams.map(c => c.id),
          open: cams.map(c => c.open.buffer), close: cams.map(c => c.close.buffer)
        });
        workers.push(w);
      }
    });

    const totalReq = NEG_BENCH_QPS * NEG_BENCH_SEC;
    const rnd = mulberry32(9090);
    const reqs = [];
    for (let k = 0; k < totalReq; k++) {
      const w = 2 + rnd() * 28, a = rnd() * (negTotal - w);
      reqs.push([a, a + w]);
    }

    await new Promise(res => {
      const pending = new Map(), lat = [];
      let issued = 0, inFlight = 0, warm = false;
      const finish = () => {
        workers.forEach(w => w.terminate());
        const s = lat.slice().sort((x, y) => x - y);
        const q = p => s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : NaN;
        const ok = s.length > 0 && q(0.95) <= NEG_P95_LIMIT;
        logLine('  完成 ' + s.length + '/' + totalReq + ' 次，' +
                (s.length === 0 ? '无有效样本 — 未通过' :
                 'P50 ' + q(0.50).toFixed(1) +
                 ' / P95 ' + q(0.95).toFixed(1) + ' / P99 ' + q(0.99).toFixed(1) +
                 ' / max ' + s[s.length - 1].toFixed(1) + ' ms — ' +
                 (ok ? '通过（P95 ≤ ' + NEG_P95_LIMIT + ' ms）' : '超限')), ok ? 'ok' : 'bad');
        res();
      };
      const fire = () => {
        if (issued >= totalReq || inFlight >= NEG_BENCH_WORKERS * 3) return;
        const [a, b] = reqs[issued];
        const id = issued++;
        inFlight++;
        pending.set(id, performance.now());
        workers[id % NEG_BENCH_WORKERS].postMessage({ type: 'query', id, a, b });
      };
      for (const w of workers) {
        w.addEventListener('message', e => {
          if (e.data.type !== 'done') return;
          const t = pending.get(e.data.id);
          if (t != null) {
            if (warm) lat.push(performance.now() - t);
            pending.delete(e.data.id);
          }
          inFlight--;
        });
      }
      const t0 = performance.now();
      setTimeout(() => { warm = true; }, 300);
      const timer = setInterval(() => {
        const due = Math.min(totalReq, Math.floor((performance.now() - t0) / 1000 * NEG_BENCH_QPS) + 1);
        while (issued < due) fire();
      }, 4);
      setTimeout(() => {
        clearInterval(timer);
        const deadline = performance.now() + 600;
        const wait = () => {
          if (pending.size === 0 || performance.now() > deadline) finish();
          else setTimeout(wait, 5);
        };
        wait();
      }, NEG_BENCH_SEC * 1000 + 50);
    });
  } finally {
    btn.disabled = false;
  }
}

// ---------- 启动 ----------
function statusText() {
  return '样本 ' + n.toLocaleString() + ' 条 · 全程 ' + total.toFixed(0) + ' s · 缺测 ' + ngap +
         ' 段 · ' + (SAB_OK ? '跨域隔离：是（基准用 4 线程）' : '跨域隔离：否（基准单线程）');
}

async function init() {
  setStatus('正在生成数据与底片卷…');
  await tick();
  const t0 = performance.now();
  generateData();
  const genMs = performance.now() - t0;
  const t1 = performance.now();
  generateNegatives();
  const negMs = performance.now() - t1;
  renderLegend();
  view = { t0: 0, t1: total };
  resize();
  setStatus(statusText() + ' · 生成+索引 ' + (genMs + negMs).toFixed(0) + ' ms');
  logLine('数据就绪：' + n.toLocaleString() + ' 条不等距样本，六段等温平台（含 ' + (PLATEAU_DEF.length - 1) +
          ' 段 ' + RAMP_LEN + ' s 过渡斜坡），注入缺测 ' + ngap + ' 段；生成+前缀索引 ' + genMs.toFixed(0) + ' ms。');
  logLine('底片卷就绪：' + negTotal.toLocaleString() + ' 份曝光（CAM-A / CAM-B 各 ' +
          NEG_PER_CAM.toLocaleString() + ' 帧，平均 ' + NEG_MEAN + ' s / 帧）；生成+索引 ' +
          negMs.toFixed(0) + ' ms。');
  logLine('操作：左键拖选（连续拖选仅显示当前框）· 滚轮缩放 · 右键/Shift 平移 · 双击复位。');

  $('btnReset').onclick = resetView;
  $('btnInsert').onclick = insertTest;
  $('btnAcc').onclick = accuracyTest;
  $('btnNegCheck').onclick = negCheck;
  $('btnNegBench').onclick = runNegBenchmark;
  $('btnBench').onclick = runBenchmark;
  $('btnSheetClose').onclick = closeSheet;
  $('sheetMask').onclick = e => { if (e.target === $('sheetMask')) closeSheet(); };
  window.addEventListener('resize', resize);
  window.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });
  updateStats();
  updateNegatives();
}

init();
