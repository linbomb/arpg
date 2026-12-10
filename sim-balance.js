/* ============================================================
   数值平衡体检：把所有伤害 / 承伤 / 减免 / 护盾 / 治疗摊开看
   用法：node sim-balance.js [局数=200] [--mode random,smart] [--dt 0.0167] [--json 文件] [--top 12]

   输出：
     1) 全局数值总账（输出、承伤、护盾、治疗、每秒速率、净压力）
     2) 分层压力曲线（每 5 层一段：每秒承伤 / 每秒回复 / 最低血量）
     3) 承伤来源（按怪物种类）、回复来源（按机制 / 传奇 / 套装）
     4) 选择收益（带某机制 / 传奇 / 套装 vs 不带的通关率、深度对比）
     5) 自动异常检查（无压力段、回复超过承伤、单一来源独大、收益倒挂等）
   ============================================================ */
const os = require('os');
const fs = require('fs');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const BANDS = [[1, 5], [6, 10], [11, 15], [16, 20], [21, 25], [26, 30]];

if (!isMainThread) {
  const { runOne } = require('./sim.js');
  const opt = workerData.opt;
  parentPort.on('message', (task) => {
    if (task === null) { parentPort.close(); return; }
    const { mode, from, to } = task;
    const rs = [];
    for (let i = from; i < to; i++) {
      try { rs.push(runOne(i * 11 + opt.seed, mode, { dt: opt.dt, surv: true })); }
      catch (e) { rs.push({ error: e.message }); }
    }
    parentPort.postMessage({ mode, from, rs });
  });
  parentPort.postMessage({ ready: true });
} else {
main();
}

function main() {
  const { parseArgs } = require('./sim.js');
  const a = process.argv.slice(2);
  const N = +(a.find(x => /^\d+$/.test(x)) || 200);
  const val = n => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const modes = (val('--mode') || 'random').split(',');
  const opt = parseArgs(a);
  opt.N = N; opt.modes = modes; opt.surv = true;
  const JOBS = Math.max(1, +(process.env.SIM_JOBS || os.cpus().length));
  const json = val('--json');
  const top = +(val('--top') || 12);

  const CHUNK = Math.max(1, Math.ceil(N / (JOBS * 3)));
  const tasks = [];
  for (const m of modes) for (let f = 0; f < N; f += CHUNK) tasks.push({ mode: m, from: f, to: Math.min(N, f + CHUNK) });
  const raw = {};
  for (const m of modes) raw[m] = new Array(N);

  const t0 = Date.now();
  let next = 0;
  function finish() {
    const runs = {}, failed = [];
    for (const m of modes) {
      const all = raw[m].filter(Boolean);
      runs[m] = all.filter(r => !r.error);
      failed.push(all.length - runs[m].length);
    }
    console.log(`数值体检：${N} 局/模式 · 模式 ${modes.join(' / ')} · 步长 ${opt.dt.toFixed(4)}s · ${JOBS} 并发 · 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`
      + (failed.reduce((a, b) => a + b, 0) ? ` · ⚠️ ${failed.reduce((a, b) => a + b, 0)} 局异常跳过` : ''));
    for (const m of modes) analyze(runs[m], m, top);
    if (json) { fs.writeFileSync(json, JSON.stringify(runs, null, 1)); console.log(`\n原始数据已导出：${json}`); }
  }

  let done = 0;
  const workers = [];
  for (let i = 0; i < Math.min(JOBS, tasks.length); i++) {
    const w = new Worker(__filename, { workerData: { opt } });
    w.on('error', (e) => { console.error('worker error:', e); process.exit(1); });
    w.on('message', (msg) => {
      if (msg && msg.ready) return dispatch(w);
      const { mode, from, rs } = msg;
      for (let k = 0; k < rs.length; k++) raw[mode][from + k] = rs[k];
      dispatch(w);
    });
    w.on('exit', () => { if (++done === workers.length) finish(); });
    workers.push(w);
  }
  function dispatch(w) { if (next < tasks.length) w.postMessage(tasks[next++]); else w.postMessage(null); }
}

/* ---------- 分析 ---------- */
const r1 = (v) => Math.round(v * 10) / 10;
const pct = (a, b) => b > 0 ? (a / b * 100).toFixed(1) + '%' : '—';
const pad = (s, n) => String(s).padEnd(n);

function analyze(rs, mode, top) {
  const n = rs.length;
  if (!n) { console.log(`\n=== ${mode} ===（无数据）`); return; }
  const mean = f => rs.reduce((a, r) => a + f(r), 0) / n;
  const wins = rs.filter(r => r.win).length;
  console.log(`\n########## 模式 ${mode} · ${n} 局 · 通关 ${wins}（${pct(wins, n)}）· 平均深度 ${r1(mean(r => r.depth))} · 平均时长 ${r1(mean(r => r.time) / 60)} 分 ##########`);

  /* 1) 全局总账 */
  const g = k => rs.reduce((a, r) => a + (r.surv[k] || 0), 0);
  const dealt = g('dealt'), rawIn = g('raw'), taken = g('taken'), absorb = g('absorb'), blocked = g('blocked'), heal = g('heal'), shield = g('shield');
  const secs = rs.reduce((a, r) => a + r.time, 0);
  const sustain = heal + shield;
  console.log('\n[全局总账]（所有局累加）');
  console.log(`  总输出      ${pad(dealt, 10)}  每秒 ${pad(r1(dealt / secs), 8)}  每死 1 点血打出 ${r1(dealt / Math.max(1, taken))}`);
  console.log(`  承受原始伤害 ${pad(rawIn, 9)}  每秒 ${pad(r1(rawIn / secs), 8)}  每局 ${(rawIn / n).toFixed(0)} 点（结局平均生命 ${Math.round(mean(r => r.finalHp || 0))}）`);
  console.log(`  减伤挡掉    ${pad(blocked, 10)}（${pct(blocked, rawIn)}）· 护盾挡掉 ${pad(absorb, 9)}（${pct(absorb, rawIn)}）· 真正掉血 ${pad(taken, 9)}（${pct(taken, rawIn)}）`);
  console.log(`  治疗回血    ${pad(heal, 10)}  每秒 ${r1(heal / secs)}`);
  console.log(`  护盾生成    ${pad(shield, 10)}  每秒 ${r1(shield / secs)}`);
  console.log(`  回复合计    ${pad(sustain, 10)}  ÷ 原始承伤 = ${r1(sustain / Math.max(1, rawIn))}   ← 大于 1 表示回得比挨打快`);
  const dodgeN = g('dodgeN'), guardN = g('guardN');
  const hitsN = g('hitsN'), maxHit = Math.max(...rs.map(r => r.surv.maxHit || 0));
  console.log(`  被命中 ${hitsN} 次（每局 ${(hitsN / n).toFixed(1)} 次，平均单次 ${Math.round(rawIn / Math.max(1, hitsN))} 点）· 全程最痛一击 ${maxHit} 点`);
  console.log(`  闪避 ${dodgeN} 次 · 守护免死 ${guardN} 次`);

  /* 2) 分层压力 */
  console.log('\n[分层压力]（按层段平均：每秒原始承伤 / 每秒回复 / 段末血量占比 / 段内耗时）');
  for (const [lo, hi] of BANDS) {
    let rawD = 0, healD = 0, shD = 0, tD = 0, hpLow = 0, cnt = 0, dealtD = 0, takenD = 0;
    for (const r of rs) {
      const c = r.curve || [];
      for (let i = 1; i < c.length; i++) {
        const d = c[i - 1].d;
        if (d < lo || d > hi) continue;
        rawD += c[i].raw - c[i - 1].raw; healD += c[i].heal - c[i - 1].heal; shD += c[i].shield - c[i - 1].shield;
        dealtD += c[i].dealt - c[i - 1].dealt; takenD += c[i].taken - c[i - 1].taken;
        tD += c[i].t - c[i - 1].t;
        hpLow += Math.min(c[i - 1].hp, c[i].hp) / Math.max(1, c[i].maxHp);
        cnt++;
      }
    }
    if (!cnt) { console.log(`  ${pad(lo + '-' + hi, 7)} 没有局到达过`); continue; }
    const per = (v) => v / Math.max(1, tD);
    console.log(`  ${pad(lo + '-' + hi, 7)} 承伤 ${pad(r1(per(rawD)), 6)}/s · 回复 ${pad(r1((healD + shD) / Math.max(1, tD)), 6)}/s · 掉血 ${pad(r1(per(takenD)), 6)}/s · 输出 ${pad(Math.round(dealtD / Math.max(1, tD)), 7)}/s · 段末血量 ${(hpLow / cnt * 100).toFixed(0)}% · 层均 ${(tD / cnt / (hi - lo + 1)).toFixed(0)}s/层`);
  }

  /* 2b) 逐层耗时与压力（找真正的墙在哪一层） */
  console.log('\n[逐层]（到达层数 / 层均耗时 / 最慢 10% / 该层每秒承伤 / 卡到超时判负的层次数）');
  const perDepth = [];
  for (let d = 1; d <= 30; d++) {
    let reach = 0, tSum = 0, tMax = [], rawSum = 0, stall = 0, deathAt = 0;
    for (const r of rs) {
      const c = r.curve || [];
      for (let i = 1; i < c.length; i++) {
        if (c[i - 1].d !== d) continue;
        reach++;
        const lt = c[i].t - c[i - 1].t;
        tSum += lt; tMax.push(lt);
        rawSum += c[i].raw - c[i - 1].raw;
        if (lt >= 100) stall++;
      }
      if (r.end === 'dead' && r.depth === d) deathAt++;
    }
    if (!reach) continue;
    tMax.sort((a, b) => a - b);
    const p90 = tMax[Math.min(tMax.length - 1, Math.floor(tMax.length * 0.9))];
    perDepth.push({ d, reach, avg: tSum / reach, p90, rps: rawSum / Math.max(1, tSum), stall, deathAt });
    console.log(`  ${pad('第' + d + '层', 6)} 到达 ${pad(reach, 4)} 层均 ${pad((tSum / reach).toFixed(0) + 's', 5)} P90 ${pad(p90 + 's', 6)} 承伤 ${pad(r1(rawSum / Math.max(1, tSum)) + '/s', 7)} 超时 ${pad(stall, 4)} 阵亡 ${deathAt}`);
  }

  /* 3) 来源构成 */
  const agg = (field) => {
    const o = {};
    for (const r of rs) for (const k in (r.surv[field] || {})) o[k] = (o[k] || 0) + r.surv[field][k];
    return o;
  };
  const show = (title, o, total, note) => {
    const ks = Object.keys(o).sort((a, b) => o[b] - o[a]).slice(0, top);
    console.log(`\n[${title}]`);
    if (!ks.length) console.log('  （无）');
    for (const k of ks) console.log(`  ${pad(k, 14)} ${pad(Math.round(o[k]), 9)}  ${pad(pct(o[k], total), 7)} ${note || ''}`);
  };
  show('承伤来源·怪物', agg('rawBy'), rawIn);
  show('掉血来源·怪物', agg('takenBy'), taken);
  show('治疗来源', agg('healBy'), heal);
  show('护盾来源', agg('shieldBy'), shield);
  const dmgBy = {};
  for (const r of rs) for (const k in (r.dmgBy || {})) dmgBy[k] = (dmgBy[k] || 0) + r.dmgBy[k];
  show('输出来源', dmgBy, dealt);

  /* 4) 选择收益 */
  const lift = (label, has) => {
    const A = rs.filter(has), B = rs.filter(r => !has(r));
    if (A.length < Math.max(8, n * 0.03) || B.length < 8) return null;
    const wa = A.filter(r => r.win).length / A.length, wb = B.filter(r => r.win).length / B.length;
    const da = A.reduce((a, r) => a + r.depth, 0) / A.length, db = B.reduce((a, r) => a + r.depth, 0) / B.length;
    const se = Math.sqrt(wa * (1 - wa) / A.length + wb * (1 - wb) / B.length);
    return { label, na: A.length, wa, wb, d: da - db, sig: Math.abs(wa - wb) > 2 * se };
  };
  const rows = [];
  const mechName = k => (require('./engine.js').DATA.MECHANICS[k] || {}).name || k;
  for (const k of Object.keys(E_DATA().MECHANICS)) rows.push(lift('机制 ' + mechName(k), r => (r.mechs || []).some(x => x.split(':')[0] === k)));
  for (const u of E_DATA().UNIQUES || []) rows.push(lift('传奇 ' + u.name, r => (r.uniques || []).includes(u.id)));
  for (const st of E_DATA().SETS || []) rows.push(lift('套装 ' + st.name, r => (r.sets || []).some(x => x.split(':')[0] === st.id)));
  for (const m of Object.keys(E_MUT())) rows.push(lift('质变 ' + (E_MUT()[m].name || m), r => (r.muts || []).includes(m)));
  const extra = [
    lift('觉醒（任意）', r => !!r.awake),
    lift('协同（任意）', r => (r.syns || []).length > 0),
    lift('3 件套', r => r.set3),
    lift('流派成型', r => !!r.style),
    lift('精通', r => !!r.master)
  ];
  const valid = rows.concat(extra).filter(Boolean).sort((a, b) => (b.wa - b.wb) - (a.wa - a.wb));
  console.log('\n[选择收益]（带 vs 不带，按通关率差排序；★=超出 2 倍标准误）');
  console.log(`  ${pad('项目', 16)}${pad('样本', 6)}${pad('带', 8)}${pad('不带', 8)}${pad('差', 9)}深度差`);
  for (const x of valid.slice(0, top)) {
    console.log(`  ${pad(x.label, 16)}${pad(x.na, 6)}${pad((x.wa * 100).toFixed(0) + '%', 8)}${pad((x.wb * 100).toFixed(0) + '%', 8)}${pad(((x.wa - x.wb) * 100).toFixed(1) + 'pp' + (x.sig ? '★' : ''), 9)}${(x.d >= 0 ? '+' : '') + x.d.toFixed(1)}`);
  }
  console.log('  …最差的几项：');
  for (const x of valid.slice(-Math.min(5, valid.length)).reverse()) {
    console.log(`  ${pad(x.label, 16)}${pad(x.na, 6)}${pad((x.wa * 100).toFixed(0) + '%', 8)}${pad((x.wb * 100).toFixed(0) + '%', 8)}${pad(((x.wa - x.wb) * 100).toFixed(1) + 'pp' + (x.sig ? '★' : ''), 9)}${(x.d >= 0 ? '+' : '') + x.d.toFixed(1)}`);
  }

  /* 5) 异常检查 */
  const warn = [], note = [];
  const healBy = agg('healBy'), shieldBy = agg('shieldBy'), rawBy = agg('rawBy');
  if (sustain > rawIn) warn.push(`全局回复 ${sustain} > 原始承伤 ${rawIn}（比值 ${r1(sustain / rawIn)}）：自动战斗下玩家回血快过掉血，持续压力形同虚设`);
  const burst = rs.filter(r => (r.surv.maxHit || 0) > (r.finalHp || 1) * 0.6).length;
  if (burst / n > 0.3) warn.push(`${pct(burst, n)} 的局挨过「一发 ≥60% 生命上限」的重击，而全程承伤速率又只有 ${r1(rawIn / secs)}/s → 死亡是突发秒杀而不是压力累积`);
  const topHeal = Object.keys(healBy).sort((a, b) => healBy[b] - healBy[a])[0];
  if (topHeal && healBy[topHeal] / Math.max(1, heal) > 0.6) warn.push(`治疗被「${topHeal}」独占 ${pct(healBy[topHeal], heal)}，回复手段单一`);
  // 无压力层段
  for (const [lo, hi] of BANDS) {
    let rawD = 0, tD = 0, cnt = 0;
    for (const r of rs) {
      const c = r.curve || [];
      for (let i = 1; i < c.length; i++) {
        const d = c[i - 1].d; if (d < lo || d > hi) continue;
        rawD += c[i].raw - c[i - 1].raw; tD += c[i].t - c[i - 1].t; cnt++;
      }
    }
    if (cnt && rawD / Math.max(1, tD) < 1) note.push(`${lo}-${hi} 层每秒原始承伤只有 ${r1(rawD / tD)}，几乎没有压力`);
  }
  // 血量从未吃紧
  const tight = rs.filter(r => (r.curve || []).some(c => c.hp / Math.max(1, c.maxHp) < 0.35)).length;
  if (tight / n < 0.25) warn.push(`只有 ${pct(tight, n)} 的局血量跌破过 35%，大部分局全程无生死时刻`);
  // 后期停滞
  const stalls = rs.filter(r => r.end === 'stall').length;
  if (stalls / n > 0.1) warn.push(`${pct(stalls, n)} 的局卡在「层内超时」判负（打到 30 层却清不完怪 → 后期输出跟不上血量）`);
  const timeouts = rs.filter(r => r.end === 'timeout' || r.end === 'tickcap').length;
  if (timeouts / n > 0.05) note.push(`${pct(timeouts, n)} 的局没在 ${rs[0].time ? '模拟上限' : ''}内结束`);
  // 输出膨胀
  const atk = mean(r => r.finalAtk || 0), hp = mean(r => r.finalHp || 0);
  note.push(`结局平均攻击 ${Math.round(atk)}、生命上限 ${Math.round(hp)}`);
  // 收益倒挂
  for (const x of valid) {
    if (x.sig && x.wa < x.wb - 0.08) warn.push(`「${x.label}」带了反而更容易输（${(x.wa * 100).toFixed(0)}% vs ${(x.wb * 100).toFixed(0)}%），可能设计无效或副作用过大`);
    if (x.sig && x.wa > x.wb + 0.2) warn.push(`「${x.label}」通关率碾压（${(x.wa * 100).toFixed(0)}% vs ${(x.wb * 100).toFixed(0)}%），强度可能超标`);
  }
  // 怪物承伤占比
  const topMob = Object.keys(rawBy).sort((a, b) => rawBy[b] - rawBy[a])[0];
  if (topMob && rawBy[topMob] / Math.max(1, rawIn) > 0.4) note.push(`承伤 ${pct(rawBy[topMob], rawIn)} 来自「${topMob}」，压力集中在一种怪上`);
  // 未归因
  if (rawBy['未知怪']) warn.push(`有 ${pct(rawBy['未知怪'], rawIn)} 的承伤没能归因到怪物种类，引擎里还有漏传 e 的 hurtPlayer 调用`);

  console.log('\n--- 异常检查 ---');
  if (!warn.length && !note.length) console.log('✅ 未发现异常');
  for (const w of warn) console.log('⚠️ ' + w);
  for (const x of note) console.log('· ' + x);
  return { dealt, rawIn, taken, heal, shield, sustain, warn, note };
}

function E_DATA() { return require('./engine.js').DATA; }
function E_MUT() { const E = require('./engine.js'); return E.MUTATIONS || (E.DATA && E.DATA.MUTATIONS) || {}; }
