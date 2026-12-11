/* ============================================================
   基线对比 v2
   用法：
     node sim.js 500 --baseline save --force   # 全量重存基线（覆盖需 --force）
     node sim.js 500 --baseline check          # 与基线对比，任一指纹不一致直接失败
   文件：sim-baseline.json（仓库内，可提交；可用 SIM_BASELINE 指定测试文件）

   判定规则：
   1) 先校验脚本版本、引擎内容 SHA256、TUNE 快照、精确步长、模式覆盖、种子覆盖；
      任一不一致立即 process.exit(1)，不再静默通过。
   2) 指纹通过后，|差值| 同时超过「实际意义阈值」和「2 倍合并标准误」才算告警；
      有告警时 exit(1)。
   3) 只跑了部分模式或数据量不同（如 2 局 smoke）时，仅做指纹/覆盖检查，
      不拿小样本冒充全量结论；全量同 N 时才做数值对比。
   ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const FILE = process.env.SIM_BASELINE || path.join(__dirname, 'sim-baseline.json');
const ENGINE = path.join(__dirname, 'engine.js');
const SCRIPT_VERSION = '2';
const SEED_STRIDE = 11;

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

function fail(msg) {
  console.error(`\n❌ ${msg}`);
  process.exit(1);
}

/* 稳定序列化：对象键排序后再 hash，避免属性顺序造成假差异 */
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
}
function sha256(v) {
  return crypto.createHash('sha256').update(v).digest('hex');
}
function engineHash() {
  return sha256(fs.readFileSync(ENGINE));
}
function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || null;
  } catch (e) {
    return null;
  }
}
/* 精确步长：1/60 存字符串，避免 0.0167 的精度漂移 */
function dtLabel(dt) {
  if (Math.abs(dt - 1 / 60) < 1e-12) return '1/60';
  if (Math.abs(dt - 0.1) < 1e-12) return '0.1';
  return String(Number(dt.toPrecision(15)));
}
function seedsFor(opt) {
  const out = [];
  for (let i = 0; i < opt.N; i++) out.push(i * SEED_STRIDE + (opt.seed || 0));
  return out;
}
function currentFingerprint(opt) {
  const E = require('./engine.js');
  const tune = canon(E.DATA.TUNE);
  return {
    scriptVersion: SCRIPT_VERSION,
    engineSha256: engineHash(),
    gitHead: gitHead(),
    tune,
    tuneHash: sha256(JSON.stringify(tune)),
    dt: dtLabel(opt.dt),
    dtSec: opt.dt,
    seedOffset: opt.seed,
    seedStride: SEED_STRIDE,
    seeds: seedsFor(opt),
    modes: [],
    requestedN: opt.N
  };
}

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

/* 保存：记录实际 n、指纹、种子集；覆盖整份基线必须 --force */
function save(stats, opt, meta) {
  meta = meta || {};
  const modes = Object.keys(stats || {}).sort();
  if (!modes.length) fail('没有可保存的模拟结果。');
  const nByMode = {};
  const incomplete = [];
  for (const m of modes) {
    const n = (stats[m] && stats[m].n) || 0;
    nByMode[m] = n;
    if (n !== opt.N) incomplete.push(`${m}: ${n}/${opt.N}`);
  }
  if (incomplete.length) {
    fail(`有模式未跑满，拒绝保存基线（不会以 ${opt.N} 局名义存入残缺数据）：${incomplete.join('，')}。`);
  }
  if (fs.existsSync(FILE) && !opt.force) {
    fail(`基线已存在：${FILE}
覆盖整份基线需要显式 --force；单模式 save 不允许静默覆盖其他模式。`);
  }
  const fp = currentFingerprint(opt);
  fp.modes = modes;
  const payload = {
    ts: new Date().toISOString(),
    runner: meta.runner || 'sim.js',
    failed: meta.failed || 0,
    requestedN: opt.N,
    nByMode,
    fingerprint: fp,
    stats
  };
  fs.writeFileSync(FILE, JSON.stringify(payload, null, 1));
  console.log(`\n✅ 基线已保存：${path.basename(FILE)}（${modes.length} 模式 × ${opt.N} 局 · 步长 ${fp.dt} · 引擎 ${fp.engineSha256.slice(0, 12)}${opt.force ? ' · 已覆盖' : ''}）`);
}

function check(stats, opt, meta) {
  meta = meta || {};
  if (!fs.existsSync(FILE)) {
    fail(`还没有基线文件：${FILE}
先跑一次：node sim.js <局数> --baseline save`);
  }
  let base;
  try {
    base = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    fail(`基线文件无法解析：${e.message}`);
  }
  const fp = base.fingerprint;
  if (!fp || !fp.scriptVersion) {
    fail('基线是旧格式（没有指纹），无法可靠比对；请用新脚本全量重跑并 --baseline save --force。');
  }
  if (fp.scriptVersion !== SCRIPT_VERSION) {
    fail(`基线脚本版本 ${fp.scriptVersion} 与当前 ${SCRIPT_VERSION} 不一致；请重新生成基线。`);
  }
  if (typeof fp.dt !== 'string') {
    fail('基线 dt 不是精确字符串（旧格式），请重新生成基线。');
  }
  const cur = currentFingerprint(opt);
  if (fp.dt !== cur.dt || Math.abs((fp.dtSec || 0) - cur.dtSec) > 1e-12) {
    fail(`步长不一致：基线 ${fp.dt}s，本次 ${cur.dt}s。步长会显著改变结果，两者不可比。`);
  }
  const baseModes = Object.keys(base.stats || {}).sort();
  if (!Array.isArray(fp.modes) || fp.modes.slice().sort().join(',') !== baseModes.join(',')) {
    fail('基线内部不一致：fingerprint.modes 与 stats 的模式集合不符。');
  }
  if (!base.nByMode || Object.keys(base.nByMode).sort().join(',') !== baseModes.join(',')) {
    fail('基线缺少实际局数 nByMode（或与模式集合不符），请重新生成基线。');
  }
  const curModes = Object.keys(stats || {}).sort();
  const missingModes = curModes.filter(m => !baseModes.includes(m));
  if (missingModes.length) {
    fail(`本次模式未被基线覆盖：${missingModes.join(', ')}。请用全量模式重存基线，或只跑基线已有的模式。`);
  }
  const baseSeeds = new Set(fp.seeds || []);
  const missingSeeds = cur.seeds.filter(s => !baseSeeds.has(s));
  if (missingSeeds.length) {
    fail(`本次种子不在基线种子集内（前 5 个：${missingSeeds.slice(0, 5).join(', ')}）。基线 offset=${fp.seedOffset}，本次 offset=${cur.seedOffset}；种子集不同不可比。`);
  }
  if (fp.engineSha256 !== cur.engineSha256) {
    fail(`引擎内容不一致：基线 ${fp.engineSha256.slice(0, 12)}${fp.gitHead ? ` (${fp.gitHead.slice(0, 7)})` : ''}，本次 ${cur.engineSha256.slice(0, 12)}${cur.gitHead ? ` (${cur.gitHead.slice(0, 7)})` : ''}。
      引擎改过就必须重存基线：node sim.js <局数> --baseline save --force`);
  }
  if (fp.tuneHash !== cur.tuneHash) {
    fail(`TUNE 不一致：基线 ${fp.tuneHash.slice(0, 12)}，本次 ${cur.tuneHash.slice(0, 12)}。请重存基线。`);
  }
  if (meta.runner && base.runner && meta.runner !== base.runner) {
    console.log(`⚠️ runner 不同（基线 ${base.runner} / 本次 ${meta.runner}）；请优先用同一 runner 做回归。`);
  }

  console.log('\n===== 基线对比 =====');
  console.log(`基线 ${base.requestedN} 局/模式（${String(base.ts || '').slice(0, 16).replace('T', ' ')}） · 模式 ${baseModes.length} · 步长 ${fp.dt} · 引擎 ${fp.engineSha256.slice(0, 12)}${fp.gitHead ? ` (${fp.gitHead.slice(0, 7)})` : ''}`);
  const partial = curModes.length < baseModes.length || cur.seeds.length < (fp.seeds || []).length;
  if (partial) {
    console.log(`部分检查：本次覆盖 ${curModes.length}/${baseModes.length} 个模式、${cur.seeds.length}/${(fp.seeds || []).length} 个种子；只对数据量相同的模式做数值对比。`);
  }

  let alarms = 0, compared = 0, skipped = 0;
  for (const m of curModes) {
    const curS = stats[m], old = base.stats[m];
    console.log(`\n${curS.label || m}`);
    if (curS.n !== base.nByMode[m]) {
      console.log(`  n=${curS.n}，基线 n=${base.nByMode[m]}：数据量不同，跳过数值对比（仅做指纹/覆盖检查）。`);
      skipped++;
      continue;
    }
    compared++;
    for (const metric of METRICS) {
      const b = old[metric.k], c = curS[metric.k];
      if (b == null || c == null) continue;
      const th = threshold(metric, b, c, old, curS);
      const bad = Math.abs(c - b) > th.limit;
      if (bad) alarms++;
      // 打印合并标准误（基线 + 本次），只看单侧会在某一边为 0 时误判波动很小
      const seb = seOf(metric, old), sec = seOf(metric, curS);
      const merged = Math.sqrt(seb * seb + sec * sec);
      // 没有存对应标准差的指标（如联动数）无法估计抽样误差，明确标「—」而不是假装 0
      const known = metric.rate || metric.sd;
      const num = (v) => metric.k === 'avgTime' ? (v / 60).toFixed(1) + '分' : v.toFixed(2);
      const ci = !known ? '—' : (metric.rate ? `±${(merged * 100).toFixed(1)}pp` : `±${num(merged)}`);
      const line = !known ? '—' : (metric.rate ? (th.limit * 100).toFixed(1) + 'pp' : num(th.limit));
      console.log(`  ${metric.label.padEnd(5)} ${fmt(metric, b).padStart(7)} → ${fmt(metric, c).padStart(7)}  ${deltaStr(metric, b, c).padStart(7)}${bad ? '  ⚠️' : ''}   （合并误差 ${ci}${known ? `，判定线 ${line}` : '，按实际意义阈值判定'}）`);
    }
    // 流派细分
    if (old.perStyle && curS.perStyle) {
      const rows = [];
      for (const sid in curS.perStyle) {
        const o = old.perStyle[sid], n2 = curS.perStyle[sid];
        if (!o) continue;
        const dw = n2.win - o.win;
        const se = Math.sqrt(
          Math.max(0, o.win * (1 - o.win)) / Math.max(1, o.n || 1) +
          Math.max(0, n2.win * (1 - n2.win)) / Math.max(1, n2.n || 1));
        const bad = Math.abs(dw) > Math.max(0.05, 2 * se);
        if (bad) alarms++;
        rows.push(`  ${sid.padEnd(8)} 通关 ${(o.win * 100).toFixed(0)}% → ${(n2.win * 100).toFixed(0)}%  ${dw > 0 ? '+' : ''}${(dw * 100).toFixed(1)}pp${bad ? ' ⚠️' : ''}`);
      }
      if (rows.length) { console.log('  流派细分：'); rows.forEach(r => console.log(r)); }
    }
  }
  if (alarms) {
    console.error(`\n❌ ${alarms} 项超出判定线（实际意义阈值与 2 倍标准误取大者）。`);
    process.exit(1);
  }
  if (!compared) {
    console.log(`\n✅ 指纹与覆盖检查通过（模式 ${curModes.length}/${baseModes.length}，种子 ${cur.seeds.length}/${(fp.seeds || []).length}；数据量不同，未做数值对比）。`);
  } else {
    console.log(`\n✅ 全部指标在判定线内（${compared} 个模式完成数值对比${skipped ? `，${skipped} 个模式因数据量不同跳过` : ''}）。`);
  }
}

module.exports = { save, check, SCRIPT_VERSION, METRICS, dtLabel, seedsFor };
