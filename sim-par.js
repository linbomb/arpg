/* ============================================================
   并行平衡模拟：模式 × 局数分片，固定 worker 复用 + 动态领取
   用法：node sim-par.js [局数] [选项]   （选项与 sim.js 相同）
   并发数：SIM_JOBS=4 （默认 CPU 核数）
   结果与 sim.js 完全一致（同种子、同汇总）
   ============================================================ */
const os = require('os');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread) {
  const { runOne } = require('./sim.js');
  const opt = workerData.opt;
  parentPort.on('message', (task) => {
    if (task === null) { parentPort.close(); return; }
    const { mode, from, to } = task;
    const rs = [];
    for (let i = from; i < to; i++) {
      // 单局出错不影响整批
      try { rs.push(runOne(i * 11 + opt.seed, mode, opt)); }
      catch (e) { rs.push({ error: e.message }); }
    }
    parentPort.postMessage({ mode, from, rs });
  });
  parentPort.postMessage({ ready: true });
} else {
  const { MODES, summarize, report, parseArgs } = require('./sim.js');
  const { dtLabel } = require('./baseline.js');
  const T = require('./engine.js').DATA.TUNE;

  const opt = parseArgs(process.argv.slice(2));
  const JOBS = Math.max(1, +(process.env.SIM_JOBS || os.cpus().length));
  const modes = MODES.filter(m => opt.modes.includes(m.k));

  // 分片：每个模式切 ~10 片，动态调度，天然负载均衡
  const CHUNK = Math.max(1, Math.ceil(opt.N / 10));
  const tasks = [];
  for (const m of modes) {
    for (let f = 0; f < opt.N; f += CHUNK) {
      tasks.push({ mode: m.k, from: f, to: Math.min(opt.N, f + CHUNK) });
    }
  }

  const raw = {};
  for (const m of modes) raw[m.k] = new Array(opt.N);

  const t0 = Date.now();
  let next = 0;
  const total = tasks.length;

  function finish() {
    console.log(`模拟 ${opt.N} 局/模式 · 每层 ${T.killsPerStage} 杀 · ${T.maxDepth} 层上限 · 步长 ${dtLabel(opt.dt)}s${opt.fast ? '（快速模式）' : ''} · ${JOBS} 并发`);
    const res = {}, runs = {};
    let failed = 0;
    for (const m of modes) {
      const all = raw[m.k].filter(Boolean);
      const ok = all.filter(r => !r.error);
      failed += all.length - ok.length;
      runs[m.k] = ok;
      res[m.k] = summarize(ok, m.label);
    }
    if (failed) console.log(`\n⚠️ ${failed} 局异常被跳过`);
    report(res, runs, opt, Date.now() - t0, { failed, runner: 'sim-par.js' });
  }

  let doneWorkers = 0;
  const workers = [];
  for (let i = 0; i < Math.min(JOBS, total); i++) {
    const w = new Worker(__filename, { workerData: { opt } });
    w.on('error', (e) => { console.error('worker error:', e); process.exit(1); });
    w.on('message', (msg) => {
      if (msg && msg.ready) { dispatch(w); return; }
      const { mode, from, rs } = msg;
      for (let k = 0; k < rs.length; k++) raw[mode][from + k] = rs[k];
      dispatch(w);
    });
    w.on('exit', () => {
      doneWorkers++;
      if (doneWorkers === workers.length) finish();
    });
    workers.push(w);
  }

  function dispatch(w) {
    if (next < tasks.length) w.postMessage(tasks[next++]);
    else w.postMessage(null);
  }
}
