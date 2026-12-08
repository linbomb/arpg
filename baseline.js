/* ============================================================
   基线对比
   用法：
     node sim.js 500 --baseline save     # 存当前结果为基线
     node sim.js 500 --baseline check    # 与基线对比，列出超阈值指标
   文件：sim-baseline.json（仓库内，可提交）
   ============================================================ */
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'sim-baseline.json');

const METRICS = [
  { k: 'winRate',    label: '通关率',     rate: true,  abs: 0.03 },
  { k: 'avgDepth',   label: '平均深度',   abs: 0.5 },
  { k: 'avgTime',    label: '平均时长',   rel: 0.05 },
  { k: 'avgLevel',   label: '平均等级',   abs: 0.3 },
  { k: 'styleRate',  label: '流派成型率', rate: true,  abs: 0.03 },
  { k: 'masterRate', label: '精通率',     rate: true,  abs: 0.02 },
  { k: 'set4Rate',   label: '4件套率',    rate: true,  abs: 0.03 },
  { k: 'synAvg',     label: '联动数',     abs: 0.3 },
  { k: 'awakeRate',  label: '觉醒率',     rate: true,  abs: 0.02 }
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

function exceeded(m, b, c) {
  const d = c - b;
  if (m.rel != null) return Math.abs(d) / Math.max(1e-9, Math.abs(b)) > m.rel;
  return Math.abs(d) > m.abs;
}

function save(stats, N) {
  fs.writeFileSync(FILE, JSON.stringify({ ts: new Date().toISOString(), N, stats }, null, 1));
  console.log(`\n✅ 基线已保存：sim-baseline.json（${N} 局/模式）`);
}

function check(stats, N) {
  if (!fs.existsSync(FILE)) {
    console.log('\n⚠️ 还没有基线文件，先跑一次：node sim.js 500 --baseline save');
    return;
  }
  const base = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  console.log('\n===== 基线对比 =====');
  console.log(`基线 ${base.N} 局/模式（${base.ts.slice(0, 16).replace('T', ' ')}） · 本次 ${N} 局/模式`);
  if (base.N !== N) console.log('⚠️ 两次局数不同，随机波动更大，建议同局数对比');

  let alarms = 0;
  for (const k in stats) {
    const cur = stats[k], old = base.stats[k];
    if (!old) continue;
    console.log(`\n${cur.label}`);
    for (const m of METRICS) {
      const b = old[m.k], c = cur[m.k];
      if (b == null || c == null) continue;
      const bad = exceeded(m, b, c);
      if (bad) alarms++;
      console.log(`  ${m.label.padEnd(5)} ${fmt(m, b).padStart(7)} → ${fmt(m, c).padStart(7)}  ${deltaStr(m, b, c).padStart(7)}${bad ? '  ⚠️' : ''}`);
    }
    // 流派细分
    if (old.perStyle && cur.perStyle) {
      const rows = [];
      for (const sid in cur.perStyle) {
        const o = old.perStyle[sid], n2 = cur.perStyle[sid];
        if (!o) continue;
        const dw = n2.win - o.win;
        if (Math.abs(dw) > 0.05) rows.push(`  ${sid.padEnd(8)} 通关 ${(o.win * 100).toFixed(0)}% → ${(n2.win * 100).toFixed(0)}%  ${dw > 0 ? '+' : ''}${(dw * 100).toFixed(1)}pp ⚠️`);
        else rows.push(`  ${sid.padEnd(8)} 通关 ${(o.win * 100).toFixed(0)}% → ${(n2.win * 100).toFixed(0)}%`);
      }
      if (rows.length) { console.log('  流派细分：'); rows.forEach(r => console.log(r)); }
    }
  }
  console.log(alarms ? `\n⚠️ ${alarms} 项超出阈值（通关率±3pp / 深度±0.5 / 时长±5% / 成型率±3pp 等）` : '\n✅ 全部指标在阈值内');
}

module.exports = { save, check };
