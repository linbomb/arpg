/* ============================================================
   平衡模拟 v3：流派规划 vs 随机 vs 无脑
   用法：node sim.js [局数]
   ============================================================ */
const E = require('./engine.js');
const T = E.DATA.TUNE;

/* ---------- 升级选择 ---------- */
function pickUpgradeSmart(g) {
  const picks = g.pendingUpgrade;
  const hpR = g.player.hp / g.player.maxHp;
  // 0. 攻击形态（质变最大）
  let i = picks.findIndex(u => u.form && u.id === 'u_whirl');
  if (i >= 0) return i;
  i = picks.findIndex(u => u.form && u.id === 'u_sweep');
  if (i >= 0) return i;
  // 1. 流派精通
  i = picks.findIndex(u => u.style);
  if (i >= 0) return i;
  // 2. 交易型：血量充足才敢换
  if (hpR > 0.7) {
    i = picks.findIndex(u => u.trade && u.id === 't_glass');
    if (i >= 0) return i;
  }
  if (hpR > 0.55) {
    i = picks.findIndex(u => u.trade && (u.id === 't_rage' || u.id === 't_zeal'));
    if (i >= 0) return i;
  }
  if (hpR < 0.4) {
    i = picks.findIndex(u => u.trade && u.id === 't_fortress');
    if (i >= 0) return i;
  }
  // 3. 机制强化
  i = picks.findIndex(u => u.mech);
  if (i >= 0) return i;
  // 4. 通用输出向
  const order = ['u_critdmg', 'u_crit', 'u_aspeed', 'u_atk', 'u_hp'];
  for (const id of order) {
    const j = picks.findIndex(u => u.id === id);
    if (j >= 0) return j;
  }
  return 0;
}
function pickUpgradeDumb() { return 0; }

/* ---------- 换装 ---------- */
function manageSmart(g) {
  const plan = g._planStyle ? E.DATA.STYLES.find(x => x.id === g._planStyle) : null;
  const keep = plan ? plan.need : null;
  const counts = E.mechCounts(g.gear);

  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (!arr || !arr.length) continue;
    const cur = g.gear[slot];
    let best = -1, bestS = -1e9;
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      let sc = E.itemScore(it, g);
      if (keep && keep.includes(it.mech)) {
        const have = counts[it.mech] || 0;
        const curSame = cur && cur.mech === it.mech;
        if (have === 0) sc += 14;          // 缺这件，优先补
        else if (have === 1 && !curSame) sc += 6;
      }
      if (sc > bestS) { bestS = sc; best = i; }
    }
    let curS = cur ? E.itemScore(cur, g) : -1e9;
    if (keep && cur && keep.includes(cur.mech)) curS += 14;
    if (best >= 0 && bestS > curS + 2) E.equip(g, slot, best);
  }

  // 卖垃圾（每槽保留前 8）
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (arr.length > 8) {
      arr.sort((a, b) => E.itemScore(b, g) - E.itemScore(a, g));
      while (arr.length > 8) E.sell(g, slot, arr.length - 1);
    }
  }
  // 合成稀有
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (g.gold < T.fuseCost) break;
    let done = false;
    for (let i = 0; i < arr.length && !done; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        if (arr[i].rarity < 3 && arr[j].rarity < 3 && Math.max(arr[i].rarity, arr[j].rarity) >= 1) {
          if (E.fuse(g, slot, i, j)) { done = true; break; }
        }
      }
    }
  }
}

/* ---------- 纯战力：只挑分数最高的 ---------- */
function managePower(g) {
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (!arr || !arr.length) continue;
    let best = -1, bestS = -1e9;
    for (let i = 0; i < arr.length; i++) {
      const sc = E.itemScore(arr[i]);
      if (sc > bestS) { bestS = sc; best = i; }
    }
    const cur = g.gear[slot];
    const curS = cur ? E.itemScore(cur, g) : -1e9;
    if (best >= 0 && bestS > curS + 2) E.equip(g, slot, best);
  }
  cleanup(g);
}

/* ---------- 凑套装：优先同套装件 ---------- */
function manageSet(g) {
  const cnt = {};
  for (const sl of E.SLOTS) { const it = g.gear[sl]; if (it && it.setId) cnt[it.setId] = (cnt[it.setId] || 0) + 1; }
  let target = null, mx = 0;
  for (const k in cnt) if (cnt[k] > mx) { mx = cnt[k]; target = k; }
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (!arr || !arr.length) continue;
    const cur = g.gear[slot];
    let best = -1, bestS = -1e9;
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      let sc = E.itemScore(it, g);
      if (target && it.setId === target) sc += 18;
      if (sc > bestS) { bestS = sc; best = i; }
    }
    let curS = cur ? E.itemScore(cur, g) : -1e9;
    if (target && cur && cur.setId === target) curS += 18;
    if (best >= 0 && bestS > curS + 2) E.equip(g, slot, best);
  }
  cleanup(g);
}

function manageRandEquip(g) {
  // 随机搭配：随机换装，不看属性，也不清理垃圾（池子里混着差装备）
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (!arr || !arr.length) continue;
    if (g.rng() < 0.18) E.equip(g, slot, Math.floor(g.rng() * arr.length));
  }
  // 偶尔会随手合成一下（不系统）
  if (g.rng() < 0.25) cleanup(g);
  else for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    while (arr.length > 8) E.sell(g, slot, Math.floor(g.rng() * arr.length));
  }
}

function manageRandom(g) {
  // 乱选：有什么穿什么，不比较
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (!arr || !arr.length) continue;
    if (!g.gear[slot]) E.equip(g, slot, 0);
  }
  cleanup(g);
}

function cleanup(g) {
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (arr.length > 8) {
      arr.sort((a, b) => E.itemScore(b, g) - E.itemScore(a, g));
      while (arr.length > 8) E.sell(g, slot, arr.length - 1);
    }
  }
  for (const slot of E.SLOTS) {
    const arr = g.pool[slot];
    if (g.gold < T.fuseCost) break;
    let done = false;
    for (let i = 0; i < arr.length && !done; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        if (arr[i].rarity < 3 && arr[j].rarity < 3 && Math.max(arr[i].rarity, arr[j].rarity) >= 1) {
          if (E.fuse(g, slot, i, j)) { done = true; break; }
        }
      }
    }
  }
}

function stageSmart(g) {
  const hpRate = g.player.hp / g.player.maxHp;
  if (hpRate < 0.6 && g.depth > 2) E.stayStage(g);
  else E.nextStage(g);
}

/* ---------- 每层三选一：各策略怎么挑 ---------- */
function chooseByStrategy(g, mode) {
  const cs = g.choices;
  if (!cs || !cs.length) return;
  if (mode === 'dumb') { E.skipChoice(g); return; }   // 无脑：从不拿装备
  if (mode === 'legendary') {
    // 真实玩家行为：看到传说就拿，没有传说就按战力选
    let bi = -1, bs = -1e9;
    for (let i = 0; i < cs.length; i++) {
      const it = cs[i];
      if (it.kind === 'route' && it.route === 'rest') { bi = i; bs = 1e9; }
      if (it.kind) continue;
      if ((it.rarity || 0) >= 3) { bi = i; bs = 1e9; break; }
    }
    if (bi < 0) {
      for (let i = 0; i < cs.length; i++) {
        const it = cs[i];
        if (it.kind === 'upg' || it.kind === 'reforge' || it.kind === 'mech') { if (20 > bs) { bs = 20; bi = i; } continue; }
        if (it.kind) continue;
        const cur = g.gear[it.slot];
        const sc = E.itemScore(it, g) - (cur ? E.itemScore(cur, g) : 0);
        if (sc > bs) { bs = sc; bi = i; }
      }
    }
    if (bi < 0) E.skipChoice(g); else E.chooseItem(g, bi);
    return;
  }
  if (mode === 'atkonly') {
    // 只选输出机制，从不选生存（模拟"乱选"：无吸血/护盾/回血）
    let bi = -1, bs = -1e9;
    for (let i = 0; i < cs.length; i++) {
      const it = cs[i];
      if (it.kind === 'upg') {
        if (it.key === 'hp') continue;              // 不选生命
        const w = { atk: 9, crit: 12, aspeed: 10, mechBoost: 15 }[it.key] || 8;
        if (w > bs) { bs = w; bi = i; }
        continue;
      }
      if (it.mech === 'lifesteal' || it.mech === 'shield') continue;
      const sc = E.itemScore(it, g);
      if (sc > bs) { bs = sc; bi = i; }
    }
    if (bi < 0) E.skipChoice(g); else E.chooseItem(g, bi);
    return;
  }
  if (mode === 'random' || mode === 'randomequip') {
    if (g.rng() < 0.10) E.skipChoice(g);
    else E.chooseItem(g, Math.floor(g.rng() * cs.length));
    return;
  }
  const plan = g._planStyle ? E.DATA.STYLES.find(x => x.id === g._planStyle) : null;
  const keep = plan ? [plan.need[0]] : null;   // 集中堆一个机制，凑共鸣/觉醒
  const counts = E.mechCounts(g.gear);
  const setCnt = {};
  for (const sl of E.SLOTS) { const it = g.gear[sl]; if (it && it.setId) setCnt[it.setId] = (setCnt[it.setId] || 0) + 1; }
  let bi = -1, bs = -1e9;
  for (let i = 0; i < cs.length; i++) {
    const it = cs[i];
    if (it.kind === 'mut') {
      // 质变：规则级强化，等效价值高于普通淬炼
      const sc = 30;
      if (sc > bs) { bs = sc; bi = i; }
      continue;
    }
    if (it.kind === 'mech') {
      // 特效升级：层级制下这是主要成长线，规划流优先补当前主流
      let sc = it.isNew ? 18 : 24;
      if (it.to >= 3) sc += 6;
      const mm = E.mainMech ? null : null;
      if (mode === 'plan' || mode === 'set') sc += 8;
      if (sc > bs) { bs = sc; bi = i; }
      continue;
    }
    if (it.kind === 'reforge') {
      // 重铸：把歪掉的机制掰回主流机制，价值高（等于定向补 build）
      const sc = 24;
      if (sc > bs) { bs = sc; bi = i; }
      continue;
    }
    if (it.kind === 'route') {
      const w = { elite: 14, vault: 17, rest: 19 }[it.route] || 10;
      if (w > bs) { bs = w; bi = i; }
      continue;
    }
    if (it.kind === 'upg') {
      // 淬炼不占槽位、不破坏 build，等效收益按维度打分（机制强化对成型 build 更值钱）
      const w = { atk: 9, hp: 14, crit: 12, aspeed: 10, mechBoost: 15 }[it.key] || 10;
      let sc = w * 1.7;
      if (it.key === 'mechBoost' && (g.mechCounts && Object.keys(g.mechCounts).length >= 2)) sc += 8;
      if (mode === 'set' && it.key === 'hp') sc += 4;
      if (sc > bs) { bs = sc; bi = i; }
      continue;
    }
    const cur = g.gear[it.slot];
    const base = E.itemScore(it, g);
    let sc = base - (cur ? E.itemScore(cur, g) : 0);
    // 机制/套装按比例加权，后期也不会被固定分差淹没
    if (keep && keep.includes(it.mech)) { const have = counts[it.mech] || 0; sc += base * (have === 0 ? 0.10 : have === 1 ? 0.35 : have === 2 ? 0.55 : 0.30); }
    if (it.setId) { const n = setCnt[it.setId] || 0; sc += base * (n >= 3 ? 0.10 : n === 2 ? 0.08 : n === 1 ? 0.30 : 0); }
    if (it.unique && !E.hasUnique(g, it.unique)) sc += base * 0.10;
    if (mode === 'set' && it.setId) {
      const n = setCnt[it.setId] || 0;
      sc += base * (n >= 2 ? 0.45 : n === 1 ? 0.35 : 0.15);
      // 拆掉已成型套装要付代价
      if (cur && cur.setId && cur.setId !== it.setId && (setCnt[cur.setId] || 0) >= 2) sc -= base * 0.40;
    }
    if (it.curse) sc -= base * 0.05;
    if (sc > bs) { bs = sc; bi = i; }
  }
  const skipVal = E.DATA.TUNE.skipGold + g.depth * 2;
  if (bi < 0 || bs < -skipVal) { E.skipChoice(g); return; }
  E.chooseItem(g, bi);
}

/* ---------- 单局 ---------- */
function runOne(seed, mode) {
  const g = E.newGame(seed);
  g.noFx = true;   // 模拟不需要特效，显著提速
  // 开局特性：按种子确定性选择（模拟"玩家选一个"）
  if (g.perkPending && g.perkChoices && g.perkChoices.length) {
    E.choosePerk(g, g.perkChoices[seed % g.perkChoices.length]);
  }
  const smart = mode !== 'dumb';
  if (mode === 'smart') {
    g._planStyle = E.DATA.STYLES[seed % E.DATA.STYLES.length].id;
    const st = E.DATA.STYLES.find(x => x.id === g._planStyle);
    if (st && st.need && st.need.length) g._prefMech = st.need[0];
  }
  let tick = 0;
  while (!g.over && tick < 400000) {
    if (g.choosing) { chooseByStrategy(g, mode); continue; }
    // 奖励现在是累计制：模拟里立刻领取，保证与之前行为一致
    if ((g.pendingChoices || 0) > 0 && E.openPending(g)) { chooseByStrategy(g, mode); continue; }
    // 简单移动 AI：靠近目标 / 躲自爆虫（真人会做的两件事）
    {
      const p = g.player;
      let best = null, bd = 1e9;
      // 优先处理远程怪（真人会先冲上去点掉射手）
      for (const e of g.enemies) {
        if (!e || e.hp <= 0) continue;
        if (e.ai === 'shoot') { best = e; bd = Math.hypot(e.x - p.x, e.y - p.y); break; }
      }
      if (!best) for (const e of g.enemies) {
        if (!e || e.hp <= 0) continue;
        const dd = Math.hypot(e.x - p.x, e.y - p.y);
        if (dd < bd) { bd = dd; best = e; }
      }
      // 站桩挂机是这游戏的最优解（自动寻路已处理走位），不额外干预
      g.input.active = false;
    }
    E.step(g, 0.1); tick++;
    if (smart && tick % 20 === 0) {
      if (mode === 'power') managePower(g);
      else if (mode === 'set') manageSet(g);
      else if (mode === 'random') manageRandom(g);
      else if (mode === 'randomequip') manageRandEquip(g);
      else manageSmart(g);
    }
    if (g.time > 3600) break;
  }
  return {
    depth: g.depth, win: g.win, time: Math.round(g.time), level: g.level,
    kills: g.killsTotal, bonds: g.bonds.length,
    syn: g.syn ? g.syn.size : 0, awake: g.awake || null,
    style: g.style || null, master: g.up.master || null,
    maxSet: g.sets && g.sets.length ? Math.max(...g.sets.map(x => x.n)) : 0,
    set4: !!(g.sets && g.sets.some(x => x.n >= 3)),
    set2: !!(g.sets && g.sets.some(x => x.n >= 2)),
    plan: g._planStyle || null,
    tier: g.maxTier || 0,
    dmg: Math.round(g.stats ? g.stats.dmg : 0)
  };
}

/* ---------- 汇总 ---------- */
function summarize(rs, n, label) {
  const wins = rs.filter(r => r.win).length;
  const avgD = (rs.reduce((a, r) => a + r.depth, 0) / n).toFixed(1);
  const avgT = rs.reduce((a, r) => a + r.time, 0) / n;
  const avgLv = (rs.reduce((a, r) => a + r.level, 0) / n).toFixed(1);
  const synAvg = (rs.reduce((a, r) => a + r.syn, 0) / n).toFixed(1);
  const awakeN = rs.filter(r => r.awake).length;
  const styleN = rs.filter(r => r.style).length;
  const masterN = rs.filter(r => r.master).length;

  console.log(`\n=== ${label} ===`);
  console.log(`  联动 ${synAvg} 个  觉醒 ${(awakeN / n * 100).toFixed(0)}%  流派成型 ${(styleN / n * 100).toFixed(0)}%  精通 ${(masterN / n * 100).toFixed(0)}%`);
  console.log(`通关率 ${(wins / n * 100).toFixed(1)}%  平均深度 ${avgD}/${T.maxDepth}  时长 ${(avgT / 60).toFixed(1)} 分钟  等级 ${avgLv}`);

  // 深度直方图
  const hist = {};
  for (const r of rs) hist[r.depth] = (hist[r.depth] || 0) + 1;
  const keys = Object.keys(hist).map(Number).sort((a, b) => a - b);
  console.log('  深度分布：');
  const maxBar = Math.max(...keys.map(k => hist[k]));
  for (const d of keys) {
    const bar = '█'.repeat(Math.round(hist[d] / maxBar * 30));
    console.log(`   ${String(d).padStart(2)}层 ${String(hist[d]).padStart(3)} ${bar}`);
  }

  // 逐层死亡率（该层死亡数 / 到达该层数）
  const reach = {}, dieAt = {};
  for (const r of rs) {
    for (let k = 1; k <= r.depth; k++) reach[k] = (reach[k] || 0) + 1;
    if (!r.win) dieAt[r.depth] = (dieAt[r.depth] || 0) + 1;
  }
  const dieLayers = Object.keys(dieAt).map(Number);
  if (dieLayers.length) {
    const top = dieLayers
      .map(d => ({ d, n: dieAt[d], r: dieAt[d] / (reach[d] || 1) }))
      .sort((a, b) => b.r - a.r)
      .slice(0, 12)
      .sort((a, b) => a.d - b.d);
    console.log('  逐层死亡率（死亡/到达，取最高的 12 层）：');
    for (const x of top) {
      console.log(`   ${String(x.d).padStart(2)}层 ${String(x.n).padStart(3)}/${String(reach[x.d]).padStart(3)}  ${(x.r * 100).toFixed(0)}%`);
    }
  }

  // 时长分位
  const ts = rs.map(r => r.time).sort((a, b) => a - b);
  const q = p => ts[Math.min(ts.length - 1, Math.floor(ts.length * p))];
  console.log(`  时长 P10/P50/P90: ${(q(0.1) / 60).toFixed(1)} / ${(q(0.5) / 60).toFixed(1)} / ${(q(0.9) / 60).toFixed(1)} 分钟`);

  // 三档分布
  const tierCnt = {0:0,1:0,2:0,3:0};
  const tierDepth = {0:[],1:[],2:[],3:[]};
  for (const r of rs) { tierCnt[r.tier||0]++; (tierDepth[r.tier||0]||tierDepth[0]).push(r.depth); }
  const tierStr = [1,2,3].map(t => {
    const arr = tierDepth[t] || [];
    const avg = arr.length ? (arr.reduce((a,b)=>a+b,0)/arr.length).toFixed(1) : '-';
    return `${t}档 ${tierCnt[t]}局(${(tierCnt[t]/n*100).toFixed(0)}%) 均深${avg}`;
  }).join(' · ');
  console.log('  档位分布：' + tierStr);

  // 成型 vs 未成型 的胜率对比
  const groups = [
    { k: 'set4', label: '4 件套成型' },
    { k: 'set2', label: '2 件套以上' },
    { k: 'master', label: '流派精通' }
  ];
  const lines = [];
  for (const gr of groups) {
    const on = rs.filter(r => gr.k === 'set2' ? r.set2 : gr.k === 'set4' ? r.set4 : !!r.master);
    const off = rs.filter(r => gr.k === 'set2' ? !r.set2 : gr.k === 'set4' ? !r.set4 : !r.master);
    if (!on.length) { lines.push(`${gr.label}: 0/${n}（0%）`); continue; }
    const wOn = on.filter(r => r.win).length;
    const wOff = off.length ? off.filter(r => r.win).length : 0;
    lines.push(`${gr.label}: ${on.length}/${n}（${(on.length / n * 100).toFixed(0)}%）· 成型后胜率 ${(wOn / on.length * 100).toFixed(0)}%`
      + (off.length ? ` · 未成型 ${(wOff / off.length * 100).toFixed(0)}%` : ''));
  }
  console.log('  成型分析：');
  for (const l of lines) console.log('   ' + l);

  // 按流派拆
  const byPlan = {};
  for (const r of rs) {
    if (!r.plan) continue;
    (byPlan[r.plan] = byPlan[r.plan] || []).push(r);
  }
  if (Object.keys(byPlan).length) {
    console.log('  各流派表现：');
    for (const k in byPlan) {
      const arr = byPlan[k], st = E.DATA.STYLES.find(x => x.id === k);
      const w = arr.filter(r => r.win).length;
      const formed = arr.filter(r => r.style === k).length;
      const mast = arr.filter(r => r.master === k).length;
      const d = (arr.reduce((a, r) => a + r.depth, 0) / arr.length).toFixed(1);
      console.log(`   ${st.name.padEnd(4)} 通关 ${(w / arr.length * 100).toFixed(0).padStart(3)}%  成型 ${(formed / arr.length * 100).toFixed(0).padStart(3)}%  精通 ${(mast / arr.length * 100).toFixed(0).padStart(3)}%  深度 ${d}`);
    }
  }

  const perStyle = {};
  for (const k in byPlan) {
    const arr = byPlan[k];
    perStyle[k] = {
      win: arr.filter(r => r.win).length / arr.length,
      formed: arr.filter(r => r.style === k).length / arr.length,
      depth: arr.reduce((a, r) => a + r.depth, 0) / arr.length
    };
  }

  return {
    label,
    winRate: wins / n,
    avgDepth: +avgD,
    avgTime: avgT,
    avgLevel: +avgLv,
    synAvg: +synAvg,
    awakeRate: awakeN / n,
    styleRate: styleN / n,
    masterRate: masterN / n,
    set4Rate: rs.filter(r => r.set4).length / n,
    set2Rate: rs.filter(r => r.set2).length / n,
    perStyle,
    death: { die: dieAt, reach }
  };
}

/* ---------- 主 ---------- */
const MODES = [
  { k: 'smart',  label: '规划流派（开局定目标，一路凑）' },
  { k: 'set',    label: '凑套装（优先同套装件）' },
  { k: 'power',  label: '只看战力（每槽选分最高）' },
  { k: 'randomequip', label: '随机搭配（随机换装）' },
  { k: 'random', label: '乱搭配（有啥穿啥，从不比较）' },
  { k: 'legendary', label: '只选传奇（无脑拿橙色）' },
  { k: 'atkonly', label: '只堆输出（从不选生存）' },
  { k: 'dumb',   label: '无脑（不换装不升级）' }
];

function main() {
  const args = process.argv.slice(2);
  const N = +(args.find(a => /^\d+$/.test(a)) || 60);
  const bi = args.indexOf('--baseline');
  const baselineMode = bi >= 0 ? (args[bi + 1] || 'check') : null;
  console.log(`模拟 ${N} 局/模式 · 每层 ${T.killsPerStage} 杀 · ${T.maxDepth} 层上限`);

  const res = {};
  const t0 = Date.now();
  for (const m of MODES) {
    const arr = [];
    for (let i = 0; i < N; i++) arr.push(runOne(i * 11 + 5, m.k));
    res[m.k] = summarize(arr, N, m.label);
  }

  console.log('\n===== 对比 =====');
  for (const m of MODES) {
    const r = res[m.k];
    console.log(`${m.label.padEnd(24)} 通关 ${(r.winRate * 100).toFixed(0).padStart(3)}%  深度 ${r.avgDepth.toFixed(1).padStart(5)}  时长 ${(r.avgTime / 60).toFixed(1).padStart(5)} 分钟`);
  }
  console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  if (baselineMode === 'save') require('./baseline.js').save(res, N);
  else if (baselineMode === 'check') require('./baseline.js').check(res, N);
}

if (require.main === module) main();
module.exports = { runOne, summarize, MODES, chooseByStrategy };
