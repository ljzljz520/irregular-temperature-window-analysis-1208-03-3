'use strict';
/* 底片（相机曝光记录）调取索引，主线程与 Worker/Node 测试共用。
 *
 * 每台相机是一卷连续底片，帧区间采用半开区间 [open, close)。
 * 选区 [a, b] 只交付“确有时间交集”（交集长度 > 0）的帧：
 *   open < b 且 close > a
 * 因此——
 *   · open < a < close 的帧（曝光跨过选区起点）入选；
 *   · close == a 或 open == b 的帧只贴边、不重叠，留在原卷；
 *   · 同一相机帧不重叠，故 close / open 单调，二分即可定位。
 * 帧号按相机独立编号；两台相机的同号帧是两个独立条目，不合并、不互相顶替。
 */

function negMulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function negUpperBound(arr, x) { // 第一个 > x 的下标
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (arr[m] <= x) lo = m + 1; else hi = m;
  }
  return lo;
}

function negLowerBound(arr, x) { // 第一个 >= x 的下标
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (arr[m] < x) lo = m + 1; else hi = m;
  }
  return lo;
}

/* cameras: [{ id, open: Float64Array, close: Float64Array, firstFrame? }]
 * 要求每台相机内 open 升序（帧不重叠），且 close[i] > open[i]。 */
function createNegativeIndex(cameras) {
  const cams = cameras.map(c => ({
    id: c.id,
    open: c.open,
    close: c.close,
    n: c.open.length,
    firstFrame: c.firstFrame == null ? 1 : c.firstFrame
  }));

  function span(c, a, b) {
    return [negUpperBound(c.close, a), negLowerBound(c.open, b)];
  }

  function queryCamera(c, a, b, out) {
    const [lo, hi] = span(c, a, b);
    for (let k = lo; k < hi && k < c.n; k++) {
      out.push({
        camera: c.id,
        frame: c.firstFrame + k,
        open: c.open[k],
        close: c.close[k],
        overlap: Math.min(c.close[k], b) - Math.max(c.open[k], a)
      });
    }
  }

  /* 完整交付（对象形式，供语义校验/小窗口使用） */
  function query(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    const groups = [], frames = [];
    for (let i = 0; i < cams.length; i++) {
      const c = cams[i], out = [];
      if (b > a) queryCamera(c, a, b, out);
      groups.push({ id: c.id, frames: out });
      for (let j = 0; j < out.length; j++) frames.push(out[j]);
    }
    return { a, b, frames, groups };
  }

  /* 紧凑交付：每组一台相机，data 按 [open, close, overlap] 三连存放，
   * 帧号 = firstFrame + 序号。避免大窗口下逐条对象分配。 */
  function queryPacked(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    const groups = [];
    for (let i = 0; i < cams.length; i++) {
      const c = cams[i];
      const [lo, hi] = span(c, Math.max(a, 0), b);
      const count = Math.max(0, Math.min(hi, c.n) - lo);
      const data = new Float64Array(count * 3);
      let j = 0;
      for (let k = lo; k < lo + count; k++) {
        data[j++] = c.open[k];
        data[j++] = c.close[k];
        data[j++] = Math.min(c.close[k], b) - Math.max(c.open[k], a);
      }
      groups.push({ id: c.id, firstFrame: c.firstFrame + lo, count, data });
    }
    return { a, b, groups };
  }

  function count(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    if (b <= a) return cams.map(() => 0);
    return cams.map(c => {
      const [lo, hi] = span(c, a, b);
      return Math.max(0, Math.min(hi, c.n) - lo);
    });
  }

  /* 贴边但未重叠、应留在原卷的帧（精确闭合 / 开启时刻与选区端点相等） */
  function borders(a, b) {
    if (a > b) { const t = a; a = b; b = t; }
    const out = [];
    for (let i = 0; i < cams.length; i++) {
      const c = cams[i];
      const k = negUpperBound(c.close, a) - 1; // 最后一个 close <= a
      if (k >= 0 && k < c.n && c.close[k] === a) {
        out.push({
          camera: c.id, frame: c.firstFrame + k, side: 'start',
          open: c.open[k], close: c.close[k]
        });
      }
      const j = negLowerBound(c.open, b);       // 第一个 open >= b
      if (j < c.n && c.open[j] === b) {
        out.push({
          camera: c.id, frame: c.firstFrame + j, side: 'end',
          open: c.open[j], close: c.close[j]
        });
      }
    }
    return out;
  }

  return { cameras: cams, query, queryPacked, count, borders };
}

/* 生成连续底片卷：每台相机独立推进，故同号帧的开闭时刻互不相同。
 * 总记录数 = ids.length × perCamera。 */
function generateExposureLog(opts) {
  const ids = opts.ids || ['A', 'B'];
  const perCam = opts.perCamera;
  const mean = opts.meanDuration == null ? 8 : opts.meanDuration;
  const jitter = opts.jitter == null ? 0.5 : opts.jitter;
  const start = opts.start == null ? 0 : opts.start;
  const skew = opts.clockSkew == null ? 0 : opts.clockSkew;
  const seed = opts.seed == null ? 1 : opts.seed;

  return ids.map((id, i) => {
    const rnd = negMulberry32(seed + i * 7919);
    const open = new Float64Array(perCam);
    const close = new Float64Array(perCam);
    let t = start + i * skew;
    for (let k = 0; k < perCam; k++) {
      open[k] = t;
      t += mean * (1 - jitter + 2 * jitter * rnd());
      close[k] = t;
    }
    return { id, firstFrame: 1, open, close };
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    createNegativeIndex, generateExposureLog, negLowerBound, negUpperBound, negMulberry32
  };
}
