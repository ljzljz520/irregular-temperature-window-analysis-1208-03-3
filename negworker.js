'use strict';
/* 底片检索基准 Worker：绑定两台相机的共享曝光卷，按请求检索并交付。 */
importScripts('negatives.js');

let index = null;

onmessage = function (e) {
  const m = e.data;
  if (m.type === 'bind') {
    const cams = m.ids.map((id, i) => ({
      id, firstFrame: 1,
      open: new Float64Array(m.open[i]),
      close: new Float64Array(m.close[i])
    }));
    index = createNegativeIndex(cams);
    postMessage({ type: 'ready' });
  } else if (m.type === 'query') {
    // 基准口径：Worker 内完成检索并核对交付内容，只回传计数与校验和。
    // 交付明细在主线程领取页按需渲染；此处避免把大窗口的打包数组跨线程序列化。
    const r = index.queryPacked(m.a, m.b);
    let count = 0, sum = 0;
    for (const g of r.groups) {
      count += g.count;
      for (let j = 0; j < g.count; j++) sum += g.data[j * 3] + g.data[j * 3 + 1];
    }
    postMessage({ type: 'done', id: m.id, count, sum });
  }
};
