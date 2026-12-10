#!/usr/bin/env node
/* ============================================================
   sim-ab.js —— 两份 sim-balance 导出的 JSON 做改前 / 改后对照

   用法：
     node sim-ab.js before.json after.json [--modes random,smart]

   设计前提：通关率是单一标量，会把 30 层体验压成一个数，
   并且对"死因结构变化"（超时 ↔ 阵亡）完全失明，所以这里
   按一组指标验收，而不是只看通关率。指标口径见 REPORT.md。
   ============================================================ */
const fs = require('fs');

const argv = process.argv.slice(2);
const modesIdx = argv.findIndex(a => a === '--modes' || a.startsWith('--modes='));
let modes = ['random', 'smart'];
if (modesIdx >= 0) modes = (argv[modesIdx].startsWith('--modes=') ? argv[modesIdx].slice(8) : argv[modesIdx + 1]).split(',');
const files = argv.filter((a, i) => !a.startsWith('--') && !(modesIdx >= 0 && argv[modesIdx] === '--modes' && i === modesIdx + 1));
if (files.length < 2) {
  console.error('用法: node sim-ab.js <改前.json> <改后.json> [--modes random,smart]');
  process.exit(1);
}

/* 分层压力段 */
const BANDS = [[1, 5], [6, 10], [11, 15], [16, 20], [21, 25], [26, 30]];

/* ---------- 指标提取 ---------- */
function pct(x) { return (x * 100).toFixed(1) + '%'; }
function q(arr, p) {
  if (!arr.length) return NaN;
  const a = arr.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))];
}
function mean(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN; }
function se(rate, n) { return Math.sqrt(Math.max(0, rate * (1 - rate)) / Math.max(1, n)); }

function stats(runs) {
  const n = runs.length;
  const wins = runs.filter(r => r.end === 'win').length;
  const time = runs.reduce((s, r) => s + r.time, 0);
  const S = k => runs.reduce((s, r) => s + ((r.surv && r.surv[k]) || 0), 0);
  const reach = {}; for (let d = 1; d <= 30; d++) reach[d] = runs.filter(r => r.depth >= d).length / n;
  /* 每局的秒数分配：curve 里每层带的累计时间 t */
  const bandOf = (lo, hi, field) => {
    const v = [];
    for (const r of runs) {
      const c = r.curve; if (!c || !c.length) continue;
      let t = 0, raw = 0;
      for (let i = 1; i < c.length; i++) {
        const d = c[i].d;
        if (d >= lo && d <= hi) { t += Math.max(0, c[i].t - c[i - 1].t); raw += Math.max(0, c[i][field] - c[i - 1][field]); }
      }
      if (t > 0) v.push(raw / t);
    }
    return mean(v);
  };
  /* 段末血量：curve 中该段最后一层的 hp/maxHp */
  const bandEndHp = (lo, hi) => {
    const v = [];
    for (const r of runs) {
      const c = r.curve; if (!c) continue;
      let best = null;
      for (const s of c) if (s.d >= lo && s.d <= hi && s.maxHp) best = s;
      if (best) v.push(best.hp / best.maxHp);
    }
    return mean(v);
  };
  const endCount = {};
  for (const r of runs) endCount[r.end] = (endCount[r.end] || 0) + 1;
  return {
    n, win: wins / n, depth: mean(runs.map(r => r.depth)), min: time / n / 60,
    end: endCount, reach,
    rawS: S('raw') / time, takenS: S('taken') / time, healS: (S('heal') + S('shield')) / time,
    sustain: (S('heal') + S('shield')) / Math.max(1, S('raw')),
    lowHpP10: q(runs.map(r => r.surv && r.surv.lowHp).filter(x => typeof x === 'number'), 0.10) / 100,
    /* 「险死还生」：血线曾跌破 25% 的局占比（全体 / 只统计打到 20 层以后的局）
       P10 最低血量在阵亡率 >50% 时恒为 0，无法区分压力，所以改用这个口径 */
    dip25: runs.filter(r => r.surv && r.surv.lowHp < 25).length / n,
    dip25Late: (() => {
      const late = runs.filter(r => r.depth >= 20 && r.surv);
      return late.length ? late.filter(r => r.surv.lowHp < 25).length / late.length : NaN;
    })(),
    maxHit: mean(runs.map(r => (r.surv && r.surv.maxHit) || 0)),
    burst45: runs.filter(r => r.surv && r.finalHp && r.surv.maxHit >= r.finalHp * 0.45).length / n,
    burst100: runs.filter(r => r.surv && r.finalHp && r.surv.maxHit >= r.finalHp).length / n,
    clampN: S('clampN') / n,
    healCut: S('healCut') / n,
    hits: S('hitsN') / n,
    bandRaw: BANDS.map(b => bandOf(b[0], b[1], 'raw')),
    bandTaken: BANDS.map(b => bandOf(b[0], b[1], 'taken')),
    bandHeal: BANDS.map(b => bandOf(b[0], b[1], 'heal')),
    bandHp: BANDS.map(b => bandEndHp(b[0], b[1])),
    bandT: BANDS.map(b => {
      const v = [];
      for (const r of runs) {
        const c = r.curve; if (!c) continue;
        for (let i = 1; i < c.length; i++) if (c[i].d >= b[0] && c[i].d <= b[1]) v.push(Math.max(0, c[i].t - c[i - 1].t));
      }
      return { p50: q(v, 0.5), p90: q(v, 0.9) };
    })
  };
}

/* ---------- 输出 ---------- */
function table(title, rows) {
  console.log('\n## ' + title);
  console.log('  ' + '指标'.padEnd(22) + ''.padEnd(4) + '改前'.padStart(11) + '改后'.padStart(12) + '差异'.padStart(12));
  console.log('  ' + '-'.repeat(60));
  for (const r of rows) console.log('  ' + String(r[0]).padEnd(22) + String(r[1]).padStart(11) + String(r[2]).padStart(12) + String(r[3]).padStart(12));
}

function paired(aRuns, bRuns) {
  const key = r => r.seed;
  const B = new Map(bRuns.map(r => [key(r), r]));
  const up = [], down = [], same = [];
  let winToLose = 0, loseToWin = 0, deadToStall = 0, stallToDead = 0;
  for (const ra of aRuns) {
    const rb = B.get(key(ra)); if (!rb) continue;
    const d = rb.depth - ra.depth;
    if (d > 0) up.push(d); else if (d < 0) down.push(-d); else same.push(0);
    if (ra.end === 'win' && rb.end !== 'win') winToLose++;
    if (ra.end !== 'win' && rb.end === 'win') loseToWin++;
    if (ra.end === 'dead' && rb.end === 'stall') deadToStall++;
    if (ra.end === 'stall' && rb.end === 'dead') stallToDead++;
  }
  return { up, down, same, winToLose, loseToWin, deadToStall, stallToDead, n: up.length + down.length + same.length };
}

const A = JSON.parse(fs.readFileSync(files[0], 'utf8'));
const B = JSON.parse(fs.readFileSync(files[1], 'utf8'));
const TARGETS = [];

for (const m of modes) {
  const ra = A[m], rb = B[m];
  if (!ra || !rb) { console.log('缺少模式 ' + m); continue; }
  const a = stats(ra), b = stats(rb);
  console.log('\n════════════════ 模式 ' + m + '（改前 ' + a.n + ' 局 / 改后 ' + b.n + ' 局）════════════════');
  const seWin = 2 * Math.sqrt(se(a.win, a.n) ** 2 + se(b.win, b.n) ** 2);
  table('结果', [
    ['通关率', pct(a.win), pct(b.win), (b.win >= a.win ? '+' : '') + pct(b.win - a.win) + (Math.abs(b.win - a.win) > seWin ? '★' : '')],
    ['平均深度', a.depth.toFixed(1), b.depth.toFixed(1), (b.depth - a.depth >= 0 ? '+' : '') + (b.depth - a.depth).toFixed(1)],
    ['平均时长(分)', a.min.toFixed(1), b.min.toFixed(1), (b.min - a.min >= 0 ? '+' : '') + (b.min - a.min).toFixed(1)],
    ['阵亡局数', a.end.dead || 0, b.end.dead || 0, (b.end.dead || 0) - (a.end.dead || 0)],
    ['超时局数', a.end.stall || 0, b.end.stall || 0, (b.end.stall || 0) - (a.end.stall || 0)]
  ]);
  table('压力', [
    ['每秒原始承伤', a.rawS.toFixed(1), b.rawS.toFixed(1), (b.rawS - a.rawS >= 0 ? '+' : '') + (b.rawS - a.rawS).toFixed(1)],
    ['每秒掉血', a.takenS.toFixed(1), b.takenS.toFixed(1), (b.takenS - a.takenS >= 0 ? '+' : '') + (b.takenS - a.takenS).toFixed(1)],
    ['每秒回复', a.healS.toFixed(1), b.healS.toFixed(1), (b.healS - a.healS >= 0 ? '+' : '') + (b.healS - a.healS).toFixed(1)],
    ['回复÷承伤', a.sustain.toFixed(2) + '×', b.sustain.toFixed(2) + '×', (b.sustain - a.sustain >= 0 ? '+' : '') + (b.sustain - a.sustain).toFixed(2)],
    ['血线曾<25%', pct(a.dip25), pct(b.dip25), (b.dip25 - a.dip25 >= 0 ? '+' : '') + pct(b.dip25 - a.dip25)],
    ['后期血线曾<25%', pct(a.dip25Late), pct(b.dip25Late), (b.dip25Late - a.dip25Late >= 0 ? '+' : '') + pct(b.dip25Late - a.dip25Late)],
    ['每局被命中', a.hits.toFixed(1), b.hits.toFixed(1), (b.hits - a.hits >= 0 ? '+' : '') + (b.hits - a.hits).toFixed(1)]
  ]);
  table('爆发风险', [
    ['最痛一击均值', Math.round(a.maxHit), Math.round(b.maxHit), Math.round(b.maxHit - a.maxHit)],
    ['≥45%血量单击', pct(a.burst45), pct(b.burst45), (b.burst45 - a.burst45 >= 0 ? '+' : '') + pct(b.burst45 - a.burst45)],
    ['≥100%血量单击', pct(a.burst100), pct(b.burst100), (b.burst100 - a.burst100 >= 0 ? '+' : '') + pct(b.burst100 - a.burst100)],
    ['单击封顶触发/局', '—', b.clampN.toFixed(1), '—'],
    ['每秒治疗封顶作废/局', '—', Math.round(b.healCut), '—']
  ]);
  console.log('\n## 到达率漏斗（改前 → 改后）与段末血量');
  console.log('  层段      改前到达   改后到达    跌幅(改后)   段末血量 改前→改后   层均耗时 P50 改前→改后   P90');
  for (let i = 0; i < BANDS.length; i++) {
    const lo = BANDS[i][0];
    const drop = i === 0 ? NaN : (1 - b.reach[BANDS[i][0]] / Math.max(1e-9, b.reach[BANDS[i - 1][1]]));
    console.log('  ' + (BANDS[i][0] + '-' + BANDS[i][1]).padEnd(9)
      + (pct(a.reach[lo]) + '').padStart(9) + (pct(b.reach[lo]) + '').padStart(10)
      + (isNaN(drop) ? '—' : pct(drop)).padStart(12)
      + ('  ' + pct(a.bandHp[i]) + '→' + pct(b.bandHp[i])).padStart(18)
      + ('   ' + Math.round(a.bandT[i].p50) + 's→' + Math.round(b.bandT[i].p50) + 's').padStart(10)
      + ('   ' + Math.round(a.bandT[i].p90) + 's→' + Math.round(b.bandT[i].p90) + 's').padStart(10));
    TARGETS.push([m, '相邻段跌幅<25%', drop, isNaN(drop) || drop < 0.25]);
  }
  console.log('  每秒原始承伤（分层）：改前 ' + a.bandRaw.map(x => x.toFixed(1)).join(' / ') + ' /s');
  console.log('                        改后 ' + b.bandRaw.map(x => x.toFixed(1)).join(' / ') + ' /s');

  const pp = paired(ra, rb);
  console.log('\n## 配对同种子（同 seed 改前 vs 改后，' + pp.n + ' 对）');
  console.log('  深度变深 ' + pp.up.length + ' 局（中位 +' + (pp.up.length ? q(pp.up, 0.5).toFixed(0) : 0) + ' 层）'
    + ' · 变浅 ' + pp.down.length + ' 局（中位 −' + (pp.down.length ? q(pp.down, 0.5).toFixed(0) : 0) + ' 层）'
    + ' · 不变 ' + pp.same.length + ' 局');
  console.log('  通关→失败 ' + pp.winToLose + ' 局 · 失败→通关 ' + pp.loseToWin + ' 局 · 阵亡→超时 ' + pp.deadToStall + ' · 超时→阵亡 ' + pp.stallToDead);
  TARGETS.push([m, '超时判负占比<10%', (b.end.stall || 0) / b.n, (b.end.stall || 0) / b.n < 0.10]);
  TARGETS.push([m, '后期掉血≥回复0.7×', b.bandTaken[5] / Math.max(0.01, b.bandHeal[5]), b.bandTaken[5] >= 0.7 * b.bandHeal[5]]);
  TARGETS.push([m, '后期段末血量<85%', b.bandHp[5], b.bandHp[5] < 0.85]);
  TARGETS.push([m, '秒杀单击<15%', b.burst100, b.burst100 < 0.15]);
  TARGETS.push([m, '平均时长≤10分', b.min, b.min <= 10]);
}

/* 决策价值：smart − random */
if (A.smart && A.random && B.smart && B.random) {
  const sa = stats(A.smart), sb = stats(A.random), na = stats(B.smart), nb = stats(B.random);
  const dA = sa.win - sb.win, dB = na.win - nb.win;
  const seA = 2 * Math.sqrt(se(sa.win, sa.n) ** 2 + se(sb.win, sb.n) ** 2);
  const seB = 2 * Math.sqrt(se(na.win, na.n) ** 2 + se(nb.win, nb.n) ** 2);
  console.log('\n## 决策价值（会选 vs 随便选的通关率差）');
  console.log('  改前 ' + pct(dA) + '（±' + pct(seA) + '）   →   改后 ' + pct(dB) + '（±' + pct(seB) + '）');
  TARGETS.push(['—', '决策价值≥20pp', dB, dB >= 0.20]);
}

console.log('\n──────── 验收清单 ────────');
for (const t of TARGETS) {
  if (isNaN(t[2])) continue;
  console.log('  ' + (t[3] ? '✅' : '⚠️ ') + ' ' + t[1] + ' [' + t[0] + '] = ' + (typeof t[2] === 'number' ? t[2].toFixed(3) : t[2]));
}
