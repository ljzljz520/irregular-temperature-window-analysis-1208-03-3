'use strict';
/* 底片调取自检：
 *   1) 交付语义（含边界、跨起点、同号帧不顶替、开闭时刻可回看）
 *   2) 200 万份曝光记录，2 个 Worker，30 次/秒，端到端 P95 < 55 ms
 */
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const os = require('node:os');
const {
  createNegativeIndex, generateExposureLog, negMulberry32
} = require('./negatives.js');

const TOTAL_RECORDS = 2000000;
const PER_CAM = TOTAL_RECORDS / 2;
const QPS = 30;
const DURATION_S = Number(process.env.NEG_DURATION_S || 30);
const P95_LIMIT_MS = 55;
const WORKERS = 2;

const camDefs = generateExposureLog({
  ids: ['CAM-A', 'CAM-B'], perCamera: PER_CAM, meanDuration: 8, jitter: 0.55,
  start: 0, clockSkew: 0.37, seed: 20261208
});

// 把两台相机的曝光卷放进 SharedArrayBuffer，供 2 个 Worker 共享
const sharedOpens = [], sharedCloses = [];
for (const c of camDefs) {
  const o = new Float64Array(new SharedArrayBuffer(c.open.length * 8));
  const cl = new Float64Array(new SharedArrayBuffer(c.close.length * 8));
  o.set(c.open); cl.set(c.close);
  sharedOpens.push(o); sharedCloses.push(cl);
}

const camNames = camDefs.map(c => c.id);
const T0 = camDefs[0].open[0];
const T1 = camDefs[0].close[PER_CAM - 1];

function sharedCameras() {
  return camNames.map((id, i) => {
    const fi = camDefs[i].firstFrame;
    return { id, firstFrame: fi,
             open: new Float64Array(sharedOpens[i].buffer),
             close: new Float64Array(sharedCloses[i].buffer) };
  });
}

// ---------- Worker 侧 ----------
if (!isMainThread) {
  const index = createNegativeIndex(sharedCameras());
  if (workerData.mode === 'serve') {
    parentPort.on('message', msg => {
      if (msg.type === 'warmup') { parentPort.postMessage({ type: 'ready' }); return; }
      if (msg.type !== 'probe') return;
      const r = index.query(msg.a, msg.b);
      // 一次领取一张单：按相机分组交付，每张附原曝光开闭时刻（可回看）
      parentPort.postMessage({
        type: 'probeDone', id: msg.id, cmdStart: msg.cmdStart,
        groups: r.groups.map(g => ({
          id: g.id,
          frames: g.frames.map(f => [f.frame, f.open, f.close, f.overlap])
        }))
      });
    });
    return;
  }
}

// ---------- 主线程侧 ----------
function bruteForce(a, b) {
  const out = [];
  for (const c of camDefs) {
    for (let k = 0; k < c.open.length; k++) {
      if (c.open[k] < b && c.close[k] > a) {
        out.push({
          camera: c.id, frame: c.firstFrame + k, open: c.open[k], close: c.close[k],
          overlap: Math.min(c.close[k], b) - Math.max(c.open[k], a)
        });
      }
    }
  }
  return out;
}

let fails = 0;
function check(name, ok, detail) {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail == null ? '' : ': ' + detail}`);
}

function semantics() {
  console.log(`曝光记录：${TOTAL_RECORDS.toLocaleString()} 条（CAM-A/CAM-B 各 ${PER_CAM.toLocaleString()} 帧）`);

  const ids = r => r.frames.map(f => f.frame).sort((x, y) => x - y);
  const ix = createNegativeIndex([{
    id: 'CAM-A', firstFrame: 1,
    open: Float64Array.of(0, 1, 2, 3), close: Float64Array.of(1, 2, 3, 4)
  }]);

  check('选区 [0.5,1.5] → 帧 1,2', ids(ix.query(0.5, 1.5)).join(',') === '1,2');
  check('选区 [1.2,2.2] → 帧 2,3', ids(ix.query(1.2, 2.2)).join(',') === '2,3');
  check('零宽选区 → 空', ix.query(1.5, 1.5).frames.length === 0);
  check('曝光跨过起点：选区 [1.7,3.1] → 帧 2,3,4', ids(ix.query(1.7, 3.1)).join(',') === '2,3,4');
  check('贴边未重叠：选区 [1.0,3.0] → 帧 2,3', ids(ix.query(1.0, 3.0)).join(',') === '2,3');
  check('贴边帧留在原卷：帧1(close==a) 与 帧4(open==b) 均不交付',
        !ix.query(1.0, 3.0).frames.some(f => f.frame === 1 || f.frame === 4));
  check('贴边清单可回看', ix.borders(1.0, 3.0).map(f => f.frame + f.side[0]).join(',') === '1s,4e');
  check('反向选区等价', ids(ix.query(3.0, 1.0)).join(',') === '2,3');

  // 两台相机同号帧：各自交付，不互相顶替
  const dual = createNegativeIndex([
    { id: 'CAM-A', firstFrame: 1, open: Float64Array.of(0, 2), close: Float64Array.of(2, 4) },
    { id: 'CAM-B', firstFrame: 1, open: Float64Array.of(0.5, 2.5), close: Float64Array.of(2.5, 4.5) }
  ]);
  const q = dual.query(2.55, 2.65);
  check('同号帧不顶替：CAM-A#2 与 CAM-B#2 同时在交付集',
        q.frames.map(f => f.camera + '#' + f.frame).sort().join(',') === 'CAM-A#2,CAM-B#2',
        q.frames.map(f => f.camera + '#' + f.frame).sort().join(','));
  const q2 = dual.query(4.1, 4.4);
  check('只有 B#2 覆盖时不得拿 A#2 顶替',
        q2.frames.map(f => f.camera + '#' + f.frame).join(',') === 'CAM-B#2',
        q2.frames.map(f => f.camera + '#' + f.frame).join(','));
  check('分组按相机分别交付，不合并同号帧',
        q.groups.map(g => g.id + ':' + g.frames.map(f => f.frame)).join(',') === 'CAM-A:2,CAM-B:2');

  const edge = createNegativeIndex([{
    id: 'CAM-A', firstFrame: 1,
    open: Float64Array.of(0, 2), close: Float64Array.of(2, 4)
  }]);
  const framesOf = r => r.frames.map(f => f.frame).join(',');
  check('帧 #1 close == 选区起点：选区 [2,3] 只交 #2', framesOf(edge.query(2, 3)) === '2');
  check('帧 #2 open == 选区终点：选区 [1,2] 只交 #1', framesOf(edge.query(1, 2)) === '1');
  check('选区 [0,2] 只交 #1，#2 贴边留卷', framesOf(edge.query(0, 2)) === '1');
  check('跨边界窄窗 [1.999,2.001] 两侧各交一张：#1 跨过起点、#2 跨过终点',
        framesOf(edge.query(1.999, 2.001)) === '1,2');
  check('交付帧带回原曝光开闭时刻',
        edge.query(1.999, 2.001).frames[0].open === 0 && edge.query(1.999, 2.001).frames[0].close === 2);

  // 200 万条上随机窗口与暴力法比对
  const fullIx = createNegativeIndex(sharedCameras());
  const rnd = negMulberry32(77);
  let mismatches = 0, delivered = 0, maxFrames = 0;
  for (let k = 0; k < 40; k++) {
    const w = 0.5 + rnd() * 30;
    const a = T0 + rnd() * (T1 - T0 - w), b = a + w;
    const key = f => f.camera + '#' + f.frame + '@' + f.open + '-' + f.close;
    const got = fullIx.query(a, b).frames.map(key).sort();
    const want = bruteForce(a, b).map(key).sort();
    delivered += got.length;
    if (got.length > maxFrames) maxFrames = got.length;
    if (got.join('|') !== want.join('|')) mismatches++;
  }
  check('200 万条记录上 40 个随机窗口与暴力法逐条一致', mismatches === 0,
        `累计交付 ${delivered} 张，单窗最多 ${maxFrames} 张`);
}

function latency() {
  return new Promise(resolve => {
    const pending = new Map();
    const lat = [];
    const totalReq = QPS * DURATION_S;
    let issued = 0, inFlight = 0, t0 = 0;
    const workers = [];
    const rndReq = negMulberry32(424242);
    const reqs = [];
    for (let k = 0; k < totalReq; k++) {
      const w = 2 + rndReq() * 28;
      const a = T0 + rndReq() * (T1 - T0 - w);
      reqs.push({ a, b: a + w });
    }

    const fire = () => {
      if (issued >= totalReq || inFlight >= WORKERS * 3) return;
      const { a, b } = reqs[issued];
      const id = issued++;
      inFlight++;
      pending.set(id, performance.now());
      workers[id % WORKERS].postMessage({ type: 'probe', id, a, b });
    };

    const quantile = (sorted, p) =>
      sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];

    const finish = () => {
      const wall = performance.now() - t0;
      workers.forEach(w => w.terminate());
      const s = lat.slice().sort((x, y) => x - y);
      if (!s.length) { resolve({ wall, count: 0 }); return; }
      resolve({
        wall, count: s.length,
        p50: quantile(s, 0.50), p95: quantile(s, 0.95), p99: quantile(s, 0.99),
        max: s[s.length - 1], missed: issued - s.length
      });
    };

    const startTiming = () => {
      t0 = performance.now();
      const timer = setInterval(() => {
        const due = Math.min(totalReq, Math.floor((performance.now() - t0) / 1000 * QPS) + 1);
        while (issued < due) fire();
      }, 4);
      setTimeout(() => {
        clearInterval(timer);
        const deadline = performance.now() + 500;
        const wait = () => {
          if (pending.size === 0 || performance.now() > deadline) finish();
          else setTimeout(wait, 5);
        };
        wait();
      }, DURATION_S * 1000 + 500);
    };

    let readyCount = 0;
    const warmupStart = performance.now();
    for (let k = 0; k < WORKERS; k++) {
      const w = new Worker(__filename, { workerData: { mode: 'serve' } });
      w.on('message', msg => {
        if (msg.type === 'ready') {
          if (++readyCount === WORKERS) startTiming();
        } else if (msg.type === 'probeDone') {
          // 一次领取的端到端 = 派发 → 该次最后一张底片抵达（交付含开闭时刻）
          const s = pending.get(msg.id);
          if (s != null) {
            lat.push(performance.now() - s);
            pending.delete(msg.id);
          }
          inFlight--;
          fire();
        }
      });
      w.on('error', e => { console.error(e); process.exitCode = 1; });
      workers.push(w);
    }
    // 索引在 Worker 首条消息前构建完成，构建/启动时间不计入端到端
    workers.forEach(w => w.postMessage({ type: 'warmup' }));
  });
}

if (isMainThread) {
  semantics();
  console.log(`\n端到端延迟：${QPS} 次/秒 × ${DURATION_S} s，${WORKERS} 个 Worker` +
              `（本机 ${os.cpus().length} 核；部署目标为二核）`);
  latency().then(r => {
    const ok = r.count > 0 && r.p95 <= P95_LIMIT_MS;
    check(`端到端 P95 ≤ ${P95_LIMIT_MS} ms`, ok,
          r.count === 0 ? '完成 0 次' :
          `P50 ${r.p50.toFixed(1)} / P95 ${r.p95.toFixed(1)} / P99 ${r.p99.toFixed(1)} / ` +
          `max ${r.max.toFixed(1)} ms，完成 ${r.count}/${QPS * DURATION_S} 次（漏 ${r.missed}），` +
          `墙钟 ${r.wall.toFixed(0)} ms`);
    process.exit(fails ? 1 : 0);
  });
}
