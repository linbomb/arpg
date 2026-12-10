/* ============================================================
   基线对比
   用法：
     node sim.js 500 --baseline save     # 存当前结果为基线
     node sim.js 500 --baseline check    # 与基线对比，列出超阈值指标
   文件：sim-baseline.json（仓库内，可提交）

   判定规则：|差值| 要同时超过「实际意义阈值」和「2 倍合并标准误」才算告警，
   避免把随机波动当成数值改动。步长不同则结果不可比，直接拒绝对比。
   ============================================================ */
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'sim-baseline.json');

const METRICS = [
  { k: 'winRate',    label: '通关率',     rate: true,  abs: 0.03, sd: null },
  { k: 'avgDepth',   label: '平均深度',   abs: 0.5,    sd: 'sdDepth' },
  { k: 'avgTime',    label: '平均时长',   rel: 0.05,   sd: 'sdTime' },
  { k: 'avgLevel',   label: '平均等级',   abs: 0.3,    sd: 'sdLevel' },
  { k: 'styleRate',  label: '流派成型率', rate: true,  abs: 0.03, sd: null },
  { k: 'masterRate', label: '精通率',     rate: true,  abs: 0.02, sd: null },
  { k: 'set3Rate',   label: '3件套率',    rate: true,  abs: 0.03, sd: null },
  { k: 'synAvg',     label: '联动数',     abs: 0.3,    sd: null },
  { k: 'awakeRate',  label: '觉醒率',     rate: true,  abs: 0.02, sd: null }
];

function fmt(m, v) {
  if (v == null) return '—';
  if (m.rate) return (v * 100).toFixed(1) + '%';
  if (m.k === 'avgTime') return (v / 60).toFixed(1) + '分';
  return v.toFixed(2);
}

function deltaStr(m, b, c) {
  const d = c - b;
  const sign = d > 0 ? '+' : '';
  if (m.rate) return sign + (d * 100).toFixed(1) + 'pp';
  if (m.rel != null) return sign + (d / Math.max(1e-9, Math.abs(b)) * 100).toFixed(1) + '%';
  return sign + d.toFixed(2);
}

/* 单侧标准误：比率用 sqrt(p(1-p)/n)，均值用 sd/sqrt(n) */
function seOf(m, s) {
  if (!s || !s.n) return 0;
  if (m.rate) { const p = Math.min(1, Math.max(0, s[m.k] || 0)); return Math.sqrt(p * (1 - p) / s.n); }
  if (m.sd && s[m.sd] != null) return s[m.sd] / Math.sqrt(s.n);
  return 0;
}

function threshold(m, b, c, oldS, curS) {
  const d = Math.abs(c - b);
  const prac = m.rel != null ? m.rel * Math.max(1e-9, Math.abs(b)) : m.abs;
  const seb = seOf(m, oldS), sec = seOf(m, curS);
  const noise = 2 * Math.sqrt(seb * seb + sec * sec);
  return { prac, noise, limit: Math.max(prac, noise) };
}

function save(stats, opt) {
  const payload = {
    ts: new Date().toISOString(),
    N: opt.N, dt: opt.dt, seed: opt.seed,
    stats
  };
  fs.writeFileSync(FILE, JSON.stringify(payload, null, 1));
  console.log(`\n✅ 基线已保存：sim-baseline.json（${opt.N} 局/模式 · 步长 ${opt.dt.toFixed(4)}s · 种子偏移 ${opt.seed}）`);
}

function check(stats, opt) {
  if (!fs.existsSync(FILE)) {
    console.log('\n⚠️ 还没有基线文件，先跑一次：node sim.js 500 --baseline save');
    return;
  }
  const base = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  console.log('\n===== 基线对比 =====');
  console.log(`基线 ${base.N} 局/模式（${base.ts.slice(0, 16).replace('T', ' ')}） · 本次 ${opt.N} 局/模式`);

  if (base.dt == null) {
    console.log('❌ 基线没有记录步长（旧版基线按 0.1s 步长生成），与本次结果不可比。');
    console.log('   请重新保存基线：node sim.js <局数> --baseline save');
    return;
  }
  if (Math.abs(base.dt - opt.dt) > 1e-9) {
    console.log(`❌ 步长不一致：基线 ${base.dt}s，本次 ${opt.dt}s。步长会显著改变结果，两者不可比。`);
    console.log('   请用相同步长重跑（默认 1/60），或重新保存基线：node sim.js <局数> --baseline save');
    return;
  }
  if (base.seed != null && base.seed !== opt.seed) {
    console.log(`⚠️ 种子偏移不同（基线 ${base.seed} / 本次 ${opt.seed}）：两组种子独立，差值里含更多随机波动`);
  }
  if (base.N !== opt.N) console.log('⚠️ 两次局数不同，随机波动更大，建议同局数对比');

  let alarms = 0;
  for (const k in stats) {
    const cur = stats[k], old = base.stats[k];
    if (!old || !cur || !cur.n) continue;
    console.log(`\n${cur.label}`);
    for (const m of METRICS) {
      const b = old[m.k], c = cur[m.k];
      if (b == null || c == null) continue;
      const th = threshold(m, b, c, old, cur);
      const bad = Math.abs(c - b) > th.limit;
      if (bad) alarms++;
      // 打印合并标准误（基线 + 本次），只看单侧会在某一边为 0 时误判波动很小
      const seb = seOf(m, old), sec = seOf(m, cur);
      const merged = Math.sqrt(seb * seb + sec * sec);
      // 没有存对应标准差的指标（如联动数）无法估计抽样误差，明确标「—」而不是假装 0
      const known = m.rate || m.sd;
      const num = (v) => m.k === 'avgTime' ? (v / 60).toFixed(1) + '分' : v.toFixed(2);
      const ci = !known ? '—' : (m.rate ? `±${(merged * 100).toFixed(1)}pp` : `±${num(merged)}`);
      const line = !known ? '—' : (m.rate ? (th.limit * 100).toFixed(1) + 'pp' : num(th.limit));
      console.log(`  ${m.label.padEnd(5)} ${fmt(m, b).padStart(7)} → ${fmt(m, c).padStart(7)}  ${deltaStr(m, b, c).padStart(7)}${bad ? '  ⚠️' : ''}   （合并误差 ${ci}${known ? `，判定线 ${line}` : '，按实际意义阈值判定'}）`);
    }
    // 流派细分
    if (old.perStyle && cur.perStyle) {
      const rows = [];
      for (const sid in cur.perStyle) {
        const o = old.perStyle[sid], n2 = cur.perStyle[sid];
        if (!o) continue;
        const dw = n2.win - o.win;
        const se = Math.sqrt(
          Math.max(0, o.win * (1 - o.win)) / Math.max(1, o.n || 1) +
          Math.max(0, n2.win * (1 - n2.win)) / Math.max(1, n2.n || 1));
        if (Math.abs(dw) > Math.max(0.05, 2 * se)) rows.push(`  ${sid.padEnd(8)} 通关 ${(o.win * 100).toFixed(0)}% → ${(n2.win * 100).toFixed(0)}%  ${dw > 0 ? '+' : ''}${(dw * 100).toFixed(1)}pp ⚠️`);
        else rows.push(`  ${sid.padEnd(8)} 通关 ${(o.win * 100).toFixed(0)}% → ${(n2.win * 100).toFixed(0)}%`);
      }
      if (rows.length) { console.log('  流派细分：'); rows.forEach(r => console.log(r)); }
    }
  }
  console.log(alarms ? `\n⚠️ ${alarms} 项超出判定线（实际意义阈值与 2 倍标准误取大者）` : '\n✅ 全部指标在判定线内');
}

module.exports = { save, check };
