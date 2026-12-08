'use strict';
/* 共享查询引擎：主线程、Web Worker、Node 测试均可加载。
 * 均值按实际采集时间加权（梯形积分），与采样点密度无关；
 * 区间查询 O(log n)：前缀积分数组 + 二分定位。 */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (arr[m] < x) lo = m + 1; else hi = m;
  }
  return lo;
}

/* db: { times, temp, prefix, gapStart, gapEnd, plateaus, pieces, gapThresh }
 * - prefix[k] = 截至第 k 个样本的累计梯形积分（dt > gapThresh 的段计 0）
 * - plateaus: [{t0,t1,T}]      六段等温平台
 * - pieces:   [{t0,t1,T0,T1}]  平台 + 过渡斜坡，用于解析真值
 * - gapStart/gapEnd: 实际缺测时段（已按数据对齐，升序） */
function createEngine(db) {
  const times = db.times, temp = db.temp, P = db.prefix;
  const gapS = db.gapStart, gapE = db.gapEnd;
  const plateaus = db.plateaus, pieces = db.pieces, gapThresh = db.gapThresh;
  const n = times.length, ng = gapS.length;

  function gapOverlap(a, b) {
    let s = 0;
    for (let k = 0; k < ng; k++) {
      if (gapE[k] <= a) continue;
      if (gapS[k] >= b) break;
      const o0 = gapS[k] > a ? gapS[k] : a;
      const o1 = gapE[k] < b ? gapE[k] : b;
      if (o1 > o0) s += o1 - o0;
    }
    return s;
  }

  function gapsIn(a, b) {
    const out = [];
    for (let k = 0; k < ng; k++) {
      if (gapE[k] <= a) continue;
      if (gapS[k] >= b) break;
      const o0 = gapS[k] > a ? gapS[k] : a;
      const o1 = gapE[k] < b ? gapE[k] : b;
      if (o1 > o0) out.push([o0, o1]);
    }
    return out;
  }

  /* [a,b] 内的时间加权积分（要求 times[0] <= a < b <= times[n-1]） */
  function integrate(a, b) {
    const i = lowerBound(times, a);       // 第一个 >= a 的样本
    const j = lowerBound(times, b) - 1;   // 最后一个 <= b 的样本
    let s = 0;
    if (j < i) {                          // a、b 落在同一段内
      if (i > 0 && i < n) {
        const dt = times[i] - times[i - 1];
        if (dt <= gapThresh) {
          const f = (temp[i] - temp[i - 1]) / dt;
          const fa = temp[i - 1] + f * (a - times[i - 1]);
          const fb = temp[i - 1] + f * (b - times[i - 1]);
          s = 0.5 * (fa + fb) * (b - a);
        }
      }
      return s;
    }
    if (i > 0 && a > times[i - 1]) {      // 左端部分段
      const dt = times[i] - times[i - 1];
      if (dt <= gapThresh) {
        const fa = temp[i - 1] + (temp[i] - temp[i - 1]) * (a - times[i - 1]) / dt;
        s += 0.5 * (fa + temp[i]) * (times[i] - a);
      }
    }
    if (j >= i) s += P[j] - P[i];         // 中间整段
    if (j + 1 < n && b > times[j]) {      // 右端部分段
      const dt = times[j + 1] - times[j];
      if (dt <= gapThresh) {
        const fb = temp[j] + (temp[j + 1] - temp[j]) * (b - times[j]) / dt;
        s += 0.5 * (temp[j] + fb) * (b - times[j]);
      }
    }
    return s;
  }

  /* 分段解析积分（平台为常值、斜坡为线性，均精确） */
  function analyticIntegral(a, b) {
    let s = 0;
    for (let k = 0; k < pieces.length; k++) {
      const pc = pieces[k];
      if (pc.t1 <= a) continue;
      if (pc.t0 >= b) break;
      const u = pc.t0 > a ? pc.t0 : a;
      const v = pc.t1 < b ? pc.t1 : b;
      if (v <= u) continue;
      const L = pc.t1 - pc.t0, r = pc.T1 - pc.T0;
      s += pc.T0 * (v - u) + (r === 0 ? 0 : r * ((v - pc.t0) * (v - pc.t0) - (u - pc.t0) * (u - pc.t0)) / (2 * L));
    }
    return s;
  }

  function query(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    const t0 = times[0], t1 = times[n - 1];
    if (a < t0) a = t0;
    if (b > t1) b = t1;
    const integral = integrate(a, b);
    const missing = gapOverlap(a, b);
    const covered = (b - a) - missing;
    const pl = [];
    for (let k = 0; k < plateaus.length; k++) {
      const p = plateaus[k];
      const o0 = p.t0 > a ? p.t0 : a;
      const o1 = p.t1 < b ? p.t1 : b;
      pl.push({ T: p.T, t0: p.t0, t1: p.t1, overlap: o1 > o0 ? o1 - o0 : 0 });
    }
    return {
      a, b, width: b - a, integral, covered, missing,
      mean: covered > 0 ? integral / covered : NaN,
      plateaus: pl, gaps: gapsIn(a, b)
    };
  }

  /* 按时长计算的解析均值（扣除缺测时段，与 query 同口径） */
  function analyticMean(a, b) {
    let s = analyticIntegral(a, b);
    for (let k = 0; k < ng; k++) {
      if (gapE[k] <= a) continue;
      if (gapS[k] >= b) break;
      const o0 = gapS[k] > a ? gapS[k] : a;
      const o1 = gapE[k] < b ? gapE[k] : b;
      if (o1 > o0) s -= analyticIntegral(o0, o1);
    }
    const covered = (b - a) - gapOverlap(a, b);
    return covered > 0 ? s / covered : NaN;
  }

  return { query, analyticMean, gapOverlap, integrate };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createEngine, mulberry32, lowerBound };
}
