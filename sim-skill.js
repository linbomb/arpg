/* ============================================================
   初始武器 N 杀诊断：各技能 / 机制 / 普攻的次数与伤害，附异常检查
   用法：node sim-skill.js [击杀数=100] [--mode pure|gear|both] [--seed 5] [--dt 0.0167] [--json 文件]

   模式：
     pure  不拿任何三选一 —— 只有初始短剑 + 普攻 + 3 个武器技能（技能基线）
     gear  正常拿装备/特效/淬炼，但绝不换武器（机制 + 技能混合）
     both  两种都跑（默认）
   统计依赖引擎里的测试钩子（g._dmgBy / g._mechBy / g._atkStat / g._skStat / g.skillStats），
   这些字段不设时引擎行为完全不变。
   ============================================================ */
const fs = require('fs');
const E = require('./engine.js');
const T = E.DATA.TUNE;

const REAL_DT = 1 / 60;

/* ---------- 三选一策略 ---------- */
function choosePure(g) { E.skipChoice(g); }

function chooseKeepWeapon(g) {
  const cs = g.choices;
  if (!cs || !cs.length) return;
  let bi = -1, bs = -1e9;
  for (let i = 0; i < cs.length; i++) {
    const it = cs[i];
    // 保持初始武器：武器槽的装备和重铸一律不碰
    if (it.slot === 'weapon' && (!it.kind || it.kind === 'reforge')) continue;
    let sc;
    if (it.kind === 'mut') sc = 30;
    else if (it.kind === 'mech') sc = it.isNew ? 18 : 24;
    else if (it.kind === 'upg') sc = 15;
    else if (it.kind === 'route') sc = 10;
    else {
      const cur = g.gear[it.slot];
      sc = E.itemScore(it, g) - (cur ? E.itemScore(cur, g) : 0);
    }
    if (sc > bs) { bs = sc; bi = i; }
  }
  if (bi < 0 || bs < 0) E.skipChoice(g); else E.chooseItem(g, bi);
}

/* ---------- 单局 ---------- */
function run(seed, killsTarget, dt, mode) {
  const g = E.newGame(seed);
  g.noFx = true;
  g._dmgBy = {};                        // 伤害来源 → { dmg, hits, crit, kills, overkill }
  g._mechBy = {};                       // 机制 id → 触发次数
  g._atkStat = { atk: 0, crit: 0 };     // 普攻出手次数 / 暴击次数
  g._skStat = { try: 0, noPool: 0 };    // 技能尝试次数 / 因条件不满足而放弃的次数
  g._castBy = {};
  g._killBy = {};
  g.skillStats = {};
  if (g.perkPending && g.perkChoices && g.perkChoices.length) E.choosePerk(g, g.perkChoices[0]);

  const seen = new Set();
  let spawnedMax = 0, aliveHp = 0;
  const scan = () => {
    let hp = 0;
    for (const e of g.enemies) {
      if (!e) continue;
      if (!seen.has(e)) { seen.add(e); spawnedMax += e.maxHp || 0; }
      if (e.hp > 0) hp += e.hp;
    }
    aliveHp = hp;
  };

  const maxTicks = Math.ceil(3600 / dt) + 8;
  let tick = 0;
  while (!g.over && g.killsTotal < killsTarget && tick < maxTicks) {
    if (g.choosing) { if (mode === 'pure') choosePure(g); else chooseKeepWeapon(g); continue; }
    if ((g.pendingChoices || 0) > 0 && E.openPending(g)) continue;
    E.step(g, dt); tick++;
    scan();
  }

  const w = g.gear.weapon;
  return {
    mode, seed, dt,
    over: g.over, win: !!g.win, dead: g.over && !g.win,
    time: g.time, depth: g.depth, level: g.level,
    kills: g.killsTotal,
    hp: Math.max(0, Math.round(g.player.hp)), maxHp: Math.round(g.player.maxHp),
    weapon: w ? w.name : '(无)', weaponBase: w ? w.base : null,
    atk: Math.round(g.player.atk), crit: g.player.crit, critdmg: g.player.critdmg,
    atkInterval: g.player.atkInterval, range: g.player.range,
    gear: E.SLOTS.filter(s => g.gear[s]).map(s => `${s}:${g.gear[s].name}`).join(' '),
    mechLv: g.mechLv || {},
    dmgBy: g._dmgBy, mechBy: g._mechBy, atkStat: g._atkStat, skStat: g._skStat,
    castBy: g._castBy, killBy: g._killBy, skillStats: g.skillStats,
    spawnedMax, aliveHp
  };
}

/* ---------- 报告 ---------- */
const pct = (a, b) => b > 0 ? (a / b * 100).toFixed(1) + '%' : '-';
const pad = (s, n) => String(s).padEnd(n);

function report(r, killsTarget) {
  const dmgBy = r.dmgBy;
  const total = Object.values(dmgBy).reduce((a, o) => a + o.dmg, 0);
  const overkill = Object.values(dmgBy).reduce((a, o) => a + o.overkill, 0);
  const eff = total - overkill;
  const defs = E.DATA.WEAPON_SKILL[r.weaponBase] || [];
  // 技能清单：武器自带的全部技能（即使一次没放也要列出来），外加统计里出现的其它技能
  const skills = defs.map(s => s.id).concat(Object.keys(r.skillStats).filter(id => !defs.some(s => s.id === id)));
  const statOf = (id) => r.skillStats[id] || { name: (defs.find(s => s.id === id) || {}).name || id, cast: 0, hits: 0, zero: 0 };

  console.log(`\n=== 初始武器 ${killsTarget} 杀诊断 · 模式 ${r.mode} · seed ${r.seed} · dt ${r.dt.toFixed(4)} ===`);
  console.log(`武器 ${r.weapon}（${r.weaponBase}）· 攻击 ${r.atk} · 暴击 ${r.crit}% · 暴伤 ${r.critdmg}% · 攻速 ${r.atkInterval}s · 射程 ${r.range}`);
  console.log(`用时 ${r.time.toFixed(1)}s · 深度 ${r.depth} · 等级 ${r.level} · 击杀 ${r.kills}${r.kills < killsTarget ? '（未达标）' : ''} · 生命 ${r.hp}/${r.maxHp}${r.dead ? '（阵亡）' : ''}`);
  console.log(`装备 ${r.gear}`);

  // 普攻
  const pa = dmgBy['普攻'] || { dmg: 0, hits: 0, crit: 0, kills: 0, overkill: 0 };
  console.log(`\n[普攻] 出手 ${r.atkStat.atk} 次（暴击 ${r.atkStat.crit} 次，${pct(r.atkStat.crit, r.atkStat.atk)}）· 命中 ${pa.hits} 次 · 击杀 ${pa.kills} · 伤害 ${pa.dmg}（${pct(pa.dmg, total)}）· 命中均伤 ${pa.hits ? (pa.dmg / pa.hits).toFixed(1) : '-'}`);

  // 技能
  console.log('[技能]');
  for (const id of skills) {
    const st = statOf(id);
    const d = dmgBy[st.name] || { dmg: 0, hits: 0, crit: 0, kills: 0, overkill: 0 };
    const sk = defs.find(x => x.id === id);
    // 位移技能（突进等）本来就不带伤害，不算空放
    const zeroTxt = sk && !sk.mult ? '（位移技能，无伤害）' : `空放 ${pad(st.zero, 3)} 次`;
    console.log(`  ${pad(st.name, 4)} 释放 ${pad(st.cast, 3)} 次 · 命中 ${pad(st.hits, 3)} 次 · ${zeroTxt} · 击杀 ${pad(d.kills, 3)} · 伤害 ${pad(d.dmg, 7)}（${pad(pct(d.dmg, total), 6)}）· 每次释放均伤 ${st.cast ? (d.dmg / st.cast).toFixed(1) : '-'} · 命中均伤 ${d.hits ? (d.dmg / d.hits).toFixed(1) : '-'}`);
  }
  const castTot = Object.values(r.skillStats).reduce((a, s) => a + s.cast, 0);
  console.log(`  技能尝试 ${r.skStat.try} 次 · 条件不满足放弃 ${r.skStat.noPool} 次 · 实际释放 ${castTot} 次`);
  const tryBy = r.skStat.tryBy || {};
  console.log(`  尝试来源：${Object.keys(tryBy).map(k => `${k} ${tryBy[k]} 次`).join(' · ')}`);
  const why = r.skStat.why || {};
  const whyKeys = Object.keys(why).sort((a, b) => why[b] - why[a]);
  if (whyKeys.length) {
    console.log('  未释放原因（按来源｜技能·条件 记录，一次尝试可能命中多条）：');
    for (const k of whyKeys) console.log(`    ${pad(k, 22)} ${why[k]} 次`);
  }

  // 机制
  const mechKeys = Object.keys(r.mechBy);
  console.log('[机制]');
  if (!mechKeys.length) console.log('  （无机制）');
  for (const k of mechKeys.sort((a, b) => r.mechBy[b] - r.mechBy[a])) {
    const name = (E.DATA.MECHANICS[k] || {}).name || k;
    const d = dmgBy['机制·' + name] || { dmg: 0, hits: 0, kills: 0 };
    console.log(`  ${pad(name, 4)} Lv${pad((r.mechLv[k] || 0), 2)} 触发 ${pad(r.mechBy[k], 4)} 次 · 命中 ${pad(d.hits, 4)} 次 · 击杀 ${pad(d.kills, 3)} · 伤害 ${pad(d.dmg, 7)}（${pad(pct(d.dmg, total), 6)}）`);
  }

  // 其他来源
  const others = Object.keys(dmgBy).filter(k => k !== '普攻' && !skills.some(id => statOf(id).name === k) && !k.startsWith('机制·'));
  console.log('[其他来源]');
  if (!others.length) console.log('  （无）');
  for (const k of others.sort((a, b) => dmgBy[b].dmg - dmgBy[a].dmg)) {
    const d = dmgBy[k];
    console.log(`  ${pad(k, 10)} 命中 ${pad(d.hits, 4)} 次 · 击杀 ${pad(d.kills, 3)} · 伤害 ${pad(d.dmg, 7)}（${pad(pct(d.dmg, total), 6)}）`);
  }

  // 合计与核对
  console.log(`\n[合计] 总伤害 ${total} · 溢出 ${overkill}（${pct(overkill, total)}）· 有效伤害 ${eff}`);
  const removed = r.spawnedMax - r.aliveHp;
  console.log(`[血量核对] 出现过的怪物总血量 ${Math.round(r.spawnedMax)} · 场上剩余 ${Math.round(r.aliveHp)} · 被移除 ${Math.round(removed)} · 与有效伤害差额 ${Math.round(removed - eff)}`);
  const kbTot = Object.values(r.killBy).reduce((a, v) => a + v, 0);
  console.log(`[击杀归因] ${Object.keys(r.killBy).sort((a, b) => r.killBy[b] - r.killBy[a]).map(k => `${k} ${r.killBy[k]}`).join(' · ')}（合计 ${kbTot} / 击杀 ${r.kills}）`);

  /* ---------- 异常检查 ---------- */
  const warn = [];
  const note = [];
  if (r.kills < killsTarget) warn.push(`只杀了 ${r.kills} 个（目标 ${killsTarget}）${r.dead ? '：玩家阵亡' : '：超时'}`);
  if (r.dead) warn.push('玩家在达成目标前阵亡');

  // CD 约束：释放次数 × CD 不应明显超过用时
  for (const id of skills) {
    const st = statOf(id);
    const sk = defs.find(s => s.id === id);
    if (!sk) continue;
    if (st.cast === 0) {
      const w = Object.keys(why).filter(k => k.endsWith(st.name + '·身边无怪')).reduce((a, k) => a + why[k], 0);
      warn.push(`${st.name} 整局一次都没放过${w ? `（被「身边无怪」挡下 ${w} 次）` : ''}`);
      continue;
    }
    if (st.cast * sk.cd > r.time + sk.cd * 1.5) warn.push(`${st.name} 释放 ${st.cast} 次 × CD ${sk.cd}s = ${(st.cast * sk.cd).toFixed(0)}s，超过用时 ${r.time.toFixed(0)}s（CD 被绕过？）`);
    // 位移技能本就不带伤害
    if (!sk.mult && st.hits > 0) warn.push(`${st.name} 没有伤害倍率却有 ${st.hits} 次命中`);
    if (sk.mult && st.cast > 0 && st.zero / st.cast > 0.3) warn.push(`${st.name} 空放率 ${pct(st.zero, st.cast)}（条件判断可能过严）`);
  }

  // 倍率核对：技能单次伤害 vs 普攻单次伤害
  const baseHit = pa.hits ? pa.dmg / pa.hits : 0;
  for (const id of skills) {
    const st = statOf(id);
    const sk = defs.find(s => s.id === id);
    if (!sk || !sk.mult || !st.cast) continue;
    const d = dmgBy[st.name];
    if (!d || !d.hits) continue;
    const perHit = d.dmg / d.hits;
    const ratio = baseHit ? perHit / baseHit : 0;
    if (ratio > 0 && Math.abs(ratio - sk.mult) / sk.mult > 0.35) {
      note.push(`${st.name} 命中均伤 ${perHit.toFixed(1)} ÷ 普攻命中均伤 ${baseHit.toFixed(1)} = ${ratio.toFixed(2)}，与标称倍率 ${sk.mult} 偏差较大（暴击/唯一效果/加成可解释一部分）`);
    }
  }

  // 机制：有伤害却没记录触发
  for (const k of Object.keys(dmgBy)) {
    if (!k.startsWith('机制·')) continue;
    const name = k.slice(3);
    const id = Object.keys(E.DATA.MECHANICS).find(x => (E.DATA.MECHANICS[x].name || x) === name);
    if (id && !r.mechBy[id]) warn.push(`${k} 有伤害但没有触发记录`);
  }
  // 未标记来源
  if (dmgBy['其他'] && dmgBy['其他'].dmg / Math.max(1, total) > 0.01) warn.push(`存在未标记来源「其他」伤害 ${dmgBy['其他'].dmg}（${pct(dmgBy['其他'].dmg, total)}），引擎里有漏标的 dealDamage 调用`);
  // 数值合法性
  for (const k of Object.keys(dmgBy)) {
    const d = dmgBy[k];
    if (!(d.dmg >= 0) || !Number.isFinite(d.dmg)) warn.push(`${k} 伤害异常：${d.dmg}`);
    if (d.hits === 0 && d.dmg > 0) warn.push(`${k} 命中 0 次却有伤害 ${d.dmg}`);
    if (d.kills > d.hits) warn.push(`${k} 击杀数 ${d.kills} > 命中数 ${d.hits}`);
  }
  if (overkill / Math.max(1, total) > 0.3) note.push(`溢出伤害占比 ${pct(overkill, total)} 偏高（大量伤害打在残血/已死目标上）`);
  const gap = removed - eff;
  if (gap < -Math.max(50, total * 0.02)) warn.push(`有效伤害 ${Math.round(eff)} 比被移除的怪物血量 ${Math.round(removed)} 还多 ${Math.round(-gap)}（伤害记账可能重复）`);
  else if (gap > Math.max(50, total * 0.05)) note.push(`被移除的怪物血量比有效伤害多 ${Math.round(gap)}（来自自爆虫自爆、层主超时掉血等不经 dealDamage 的路径）`);
  if (Math.abs(kbTot - r.kills) > Math.max(2, r.kills * 0.05)) note.push(`击杀归因合计 ${kbTot} 与击杀数 ${r.kills} 相差 ${Math.abs(kbTot - r.kills)}（非伤害致死：自爆虫自爆等）`);

  console.log('\n--- 异常检查 ---');
  if (!warn.length && !note.length) console.log('✅ 未发现异常');
  for (const w of warn) console.log('⚠️ ' + w);
  for (const n of note) console.log('· ' + n);
  return { total, overkill, eff, warn, note };
}

/* ---------- 主 ---------- */
function main() {
  const a = process.argv.slice(2);
  const kills = +(a.find(x => /^\d+$/.test(x)) || 100);
  const val = n => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const mode = val('--mode') || 'both';
  const seed = +(val('--seed') || 5);
  const dt = +(val('--dt') || REAL_DT);
  const json = val('--json');
  if (!['pure', 'gear', 'both'].includes(mode)) throw new Error('--mode 只能是 pure / gear / both');

  const out = {};
  for (const m of mode === 'both' ? ['pure', 'gear'] : [mode]) {
    const r = run(seed, kills, dt, m);
    out[m] = { run: r, stat: report(r, kills) };
  }
  if (json) {
    fs.writeFileSync(json, JSON.stringify(out, null, 1));
    console.log(`\n原始数据已导出：${json}`);
  }
}

if (require.main === module) main();
module.exports = { run, report };
