/* ============================================================
   并行平衡模拟：模式 × 局数分片，固定 worker 复用 + 动态领取
   用法：node sim-par.js [局数]      （默认 60）
   并发数：SIM_JOBS=4 （默认 CPU 核数）
   结果与 sim.js 完全一致（同种子、同汇总）
   ============================================================ */
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

if (!isMainThread) {
  const { runOne } = require('./sim.js');
  parentPort.on('message', (task) => {
    if (task === null) { parentPort.close(); return; }
    const { mode, from, to } = task;
    const rs = [];
    for (let i = from; i < to; i++) rs.push(runOne(i * 11 + 5, mode));
    parentPort.postMessage({ mode, from, rs });
  });
  parentPort.postMessage({ ready: true });
} else {
  const { MODES, summarize } = require('./sim.js');
  const T = require('./engine.js').DATA.TUNE;

  const N = +(process.argv.slice(2).find(a => /^\d+$/.test(a)) || 60);
  const args = process.argv.slice(2);
  const bi = args.indexOf('--baseline');
  const baselineMode = bi >= 0 ? (args[bi + 1] || 'check') : null;
  const JOBS = Math.max(1, +(process.env.SIM_JOBS || os.cpus().length));

  // 分片：每个模式切 ~10 片，动态调度，天然负载均衡
  const CHUNK = Math.max(1, Math.ceil(N / 10));
  const tasks = [];
  for (const m of MODES) {
    for (let f = 0; f < N; f += CHUNK) {
      tasks.push({ mode: m.k, from: f, to: Math.min(N, f + CHUNK) });
    }
  }

  const results = {};
  for (const m of MODES) results[m.k] = new Array(N);

  const t0 = Date.now();
  let next = 0;
  let finished = 0;
  const total = tasks.length;

  function finish() {
    console.log(`模拟 ${N} 局/模式 · 每层 ${T.killsPerStage} 杀 · ${T.maxDepth} 层上限 · ${JOBS} 并发`);
    const res = {};
    for (const m of MODES) res[m.k] = summarize(results[m.k], N, m.label);
    console.log('\n===== 对比 =====');
    for (const m of MODES) {
      const r = res[m.k];
      console.log(`${m.label.padEnd(24)} 通关 ${(r.winRate * 100).toFixed(0).padStart(3)}%  深度 ${r.avgDepth.toFixed(1).padStart(5)}  时长 ${(r.avgTime / 60).toFixed(1).padStart(5)} 分钟`);
    }
    console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (baselineMode === 'save') require('./baseline.js').save(res, N);
    else if (baselineMode === 'check') require('./baseline.js').check(res, N);
  }

  let doneWorkers = 0;
  const workers = [];
  for (let i = 0; i < Math.min(JOBS, total); i++) {
    const w = new Worker(__filename);
    w.on('error', (e) => { console.error('worker error:', e); process.exit(1); });
    w.on('message', (msg) => {
      if (msg && msg.ready) { dispatch(w); return; }
      // 收到分片结果
      const { mode, from, rs } = msg;
      for (let k = 0; k < rs.length; k++) results[mode][from + k] = rs[k];
      dispatch(w);
    });
    w.on('exit', () => {
      doneWorkers++;
      if (doneWorkers === workers.length) finish();
    });
    workers.push(w);
  }

  function dispatch(w) {
    if (next < tasks.length) {
      w.postMessage(tasks[next++]);
    } else {
      w.postMessage(null);
    }
  }
}
