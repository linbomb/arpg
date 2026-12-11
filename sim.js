/* ============================================================
   平衡模拟 v4：流派规划 vs 随机 vs 无脑
   用法：node sim.js [局数] [选项]
     --mode a,b        只跑指定策略（smart,set,power,random,legendary,atkonly,dumb）
     --dt <秒>         步长，默认 1/60（与真实游戏主循环一致）
     --fast            步长 0.1，快速迭代用；与真实游戏不同，结果不可用于正式结论
     --seed <偏移>     换一组种子（默认 5），用来检验结论是否只在某组种子上成立
     --json <文件>     导出逐局原始数据
     --baseline save|check   保存 / 对比基线（save 覆盖整份基线需 --force）
     --force           允许覆盖已有基线（仅 --baseline save）
   说明：当前版本装备只来自「每层三选一」（引擎里没有掉落、没有背包池、没有金币），
   所以各策略的差异全部体现在三选一怎么挑；模拟不再模拟换装/卖垃圾/合成。 */
const E = require('./engine.js');
const T = E.DATA.TUNE;
const { dtLabel } = require('./baseline.js');

/* 真实游戏：index.html 主循环 dt = min(0.05, 帧间隔)，60fps 下 ≈ 1/60。
   步长会显著影响结果（实测同一策略通关率随 dt 变化可达 20pp 以上），所以默认必须对齐真实帧率。 */
const REAL_DT = 1 / 60;
const FAST_DT = 0.1;
const TIME_CAP = 3600;        // 单局模拟时间上限（秒）

/* ---------- 每层三选一：各策略怎么挑 ---------- */
function chooseByStrategy(g, mode, picks) {
  const cs = g.choices;
  if (!cs || !cs.length) return;
  const take = (i) => {
    const k = cs[i].kind || 'item';
    if (picks) picks[k] = (picks[k] || 0) + 1;
    E.chooseItem(g, i);
  };
  const skip = () => { if (picks) picks.skip = (picks.skip || 0) + 1; E.skipChoice(g); };

  if (mode === 'dumb') { skip(); return; }   // 无脑：从不拿装备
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
    if (bi < 0) skip(); else take(bi);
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
    if (bi < 0) skip(); else take(bi);
    return;
  }
  if (mode === 'random') {
    if (g.rng() < 0.10) skip();
    else take(Math.floor(g.rng() * cs.length));
    return;
  }
  if (mode === 'power') {
    // 只看战力：只认装备的战力分差，不碰质变/特效/重铸/路线/淬炼，也不看 build 协同
    let bi = -1, bs = -1e9;
    for (let i = 0; i < cs.length; i++) {
      const it = cs[i];
      if (it.kind) continue;
      const cur = g.gear[it.slot];
      const sc = E.itemScore(it) - (cur ? E.itemScore(cur) : 0);
      if (sc > bs) { bs = sc; bi = i; }
    }
    if (bi < 0 || bs < 0) { skip(); return; }   // 三个都是降级件就跳过
    take(bi);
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
      if (mode === 'set') sc += 8;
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
  // 跳过不再返还金币（引擎里没有金币），所以只在"最好的一项也是降级"时才跳过
  if (bi < 0 || bs < 0) { skip(); return; }
  take(bi);
}

/* ---------- 单局 ---------- */
function runOne(seed, mode, opt) {
  const dt = (opt && opt.dt) || REAL_DT;
  const g = E.newGame(seed);
  g.noFx = true;      // 模拟不需要特效，显著提速
  g._killBy = {};     // 击杀归因：统计各技能/普攻的击杀占比
  const surv = !!(opt && opt.surv);
  const picks = {};   // 选择构成：装备/特效/淬炼/路线/跳过 各拿了多少
  if (surv) { g._surv = { heal: {}, shield: {}, raw: {}, taken: {}, absorb: {}, blocked: {}, dodge: {}, guard: {}, clamp: {}, healCut: {}, dealt: 0 }; g._dmgBy = {}; }
  const sum = (o) => Object.values(o || {}).reduce((a, x) => a + x.amt, 0);
  const snap = (d) => ({
    d, t: Math.round(g.time),
    dealt: Math.round(g._surv.dealt),
    raw: Math.round(sum(g._surv.raw)), taken: Math.round(sum(g._surv.taken)),
    absorb: Math.round(sum(g._surv.absorb)), blocked: Math.round(sum(g._surv.blocked)),
    heal: Math.round(sum(g._surv.heal)), shield: Math.round(sum(g._surv.shield)),
    hp: Math.round(g.player.hp), maxHp: Math.round(g.player.maxHp),
    atk: Math.round(g.player.atk), dr: +(g.res.dr || 0).toFixed(3)
  });
  // 开局特性：按种子确定性选择（模拟"玩家选一个"）
  if (g.perkPending && g.perkChoices && g.perkChoices.length) {
    E.choosePerk(g, g.perkChoices[seed % g.perkChoices.length]);
  }
  if (mode === 'smart') {
    g._planStyle = E.DATA.STYLES[seed % E.DATA.STYLES.length].id;
    const st = E.DATA.STYLES.find(x => x.id === g._planStyle);
    if (st && st.need && st.need.length) g._prefMech = st.need[0];
  }
  const maxTicks = Math.ceil(TIME_CAP / dt) + 8;
  let tick = 0, lastDepth = g.depth, lowHp = 1;
  const curve = surv ? [snap(lastDepth)] : null;
  // 走位：游戏内已自动寻路/自动朝最近敌人，模拟不额外干预（真人站桩也是最优解）
  while (!g.over && tick < maxTicks) {
    if (g.choosing) { chooseByStrategy(g, mode, picks); continue; }
    // 奖励现在是累计制：模拟里立刻领取，保证与之前行为一致
    if ((g.pendingChoices || 0) > 0 && E.openPending(g)) { chooseByStrategy(g, mode, picks); continue; }
    E.step(g, dt); tick++;
    if (surv) { const pc = g.player.hp / Math.max(1, g.player.maxHp); if (pc < lowHp) lowHp = pc; }
    if (surv && g.depth !== lastDepth) { curve.push(snap(lastDepth)); lastDepth = g.depth; }
    if (g.time > TIME_CAP) break;
  }
  if (surv && curve[curve.length - 1].d === lastDepth) curve.push(snap(lastDepth));

  /* 结束原因：通关 / 阵亡 / 僵局硬超时（层内超 stageLimit+110 秒判负）/ 超时流失 / 模拟时间上限 */
  let end;
  const why = g.overReason;
  if (g.win) end = 'win';
  else if (!g.over) end = (g.time > TIME_CAP - 1e-9 || tick >= maxTicks) ? 'timeout' : 'tickcap';
  else if (why === 'stall' || why === 'drain') end = 'stall';
  else if (why === 'dead') end = 'dead';
  else end = (g.stageTime > T.stageLimit + 110) ? 'stall' : 'dead';

  const out = {
    end, seed,
    reason: why || null,
    depth: Math.min(g.depth, T.maxDepth), win: g.win, time: Math.round(g.time), level: g.level,
    kills: g.killsTotal, bonds: g.bonds.length,
    syn: g.syn ? g.syn.size : 0, awake: g.awake || null,
    style: g.style || null, master: g.up.master || null,
    maxSet: g.sets && g.sets.length ? Math.max(...g.sets.map(x => x.n)) : 0,
    set3: !!(g.sets && g.sets.some(x => x.n >= 3)),
    set2: !!(g.sets && g.sets.some(x => x.n >= 2)),
    plan: g._planStyle || null,
    tier: g.maxTier || 0,
    killBy: g._killBy,
    picks
  };
  if (surv) {
    const s = g._surv;
    const flat = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Math.round(v.amt * 100) / 100]));
    out.curve = curve;
    out.surv = {
      dealt: Math.round(s.dealt),
      raw: Math.round(sum(s.raw)), taken: Math.round(sum(s.taken)),
      absorb: Math.round(sum(s.absorb)), blocked: Math.round(sum(s.blocked)),
      heal: Math.round(sum(s.heal)), shield: Math.round(sum(s.shield)),
      hitsN: Object.values(s.raw).reduce((a, x) => a + x.n, 0),
      maxHit: Math.round(s.maxHit || 0),
      clamp: Math.round(sum(s.clamp)),
      healCut: Math.round(sum(s.healCut)),
      clampN: Object.values(s.clamp || {}).reduce((a, x) => a + x.n, 0),
      lowHp: +(lowHp * 100).toFixed(1),
      dodgeN: Object.values(s.dodge).reduce((a, x) => a + x.n, 0),
      guardN: Object.values(s.guard).reduce((a, x) => a + x.n, 0),
      takenBy: flat(s.taken), rawBy: flat(s.raw), healBy: flat(s.heal), shieldBy: flat(s.shield),
      absorbBy: flat(s.absorb), blockedBy: flat(s.blocked)
    };
    out.dmgBy = Object.fromEntries(Object.entries(g._dmgBy || {}).map(([k, v]) => [k, Math.round(v.dmg)]));
    out.mechs = Object.entries(g.mechLv || {}).map(([k, v]) => `${k}:${v}`);
    out.uniques = Object.keys(g.gear).filter(k => g.gear[k] && g.gear[k].unique).map(k => g.gear[k].unique);
    out.sets = (g.sets || []).map(x => `${x.id}:${x.n}`);
    out.muts = g.mut ? [...g.mut] : [];
    out.syns = g.syn ? [...g.syn] : [];
    out.perk = g.perk ? g.perk.id : null;
    out.weapon = g.weapon || null;
    out.finalAtk = Math.round(g.player.atk);
    out.finalHp = Math.round(g.player.maxHp);
  }
  return out;
}

/* ---------- 汇总 ---------- */
function summarize(rs, label) {
  const n = rs.length;
  if (!n) { console.log(`\n=== ${label} ===（无数据）`); return { label, n: 0 }; }
  const mean = f => rs.reduce((a, r) => a + f(r), 0) / n;
  const sd = f => { const m = mean(f); return Math.sqrt(rs.reduce((a, r) => a + (f(r) - m) * (f(r) - m), 0) / Math.max(1, n - 1)); };
  const wins = rs.filter(r => r.win).length;
  const avgD = mean(r => r.depth);
  const avgT = mean(r => r.time);
  const avgLv = mean(r => r.level);
  const synAvg = mean(r => r.syn);
  const awakeN = rs.filter(r => r.awake).length;
  const styleN = rs.filter(r => r.style).length;
  const masterN = rs.filter(r => r.master).length;

  // 结束原因
  const ends = {};
  for (const r of rs) ends[r.end] = (ends[r.end] || 0) + 1;

  console.log(`\n=== ${label} ===`);
  console.log(`  联动 ${synAvg.toFixed(1)} 个  觉醒 ${(awakeN / n * 100).toFixed(0)}%  流派成型 ${(styleN / n * 100).toFixed(0)}%  精通 ${(masterN / n * 100).toFixed(0)}%`);
  console.log(`通关率 ${(wins / n * 100).toFixed(1)}%  平均深度 ${avgD.toFixed(1)}/${T.maxDepth}  时长 ${(avgT / 60).toFixed(1)} 分钟  等级 ${avgLv.toFixed(1)}`);
  console.log(`  结束原因：通关 ${ends.win || 0} · 阵亡 ${ends.dead || 0} · 僵局超时 ${ends.stall || 0} · 模拟超时 ${(ends.timeout || 0) + (ends.tickcap || 0)}`);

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

  // 逐层死亡率（该层死亡数 / 到达该层数）；模拟超时的局属于"删失"，不计入死亡
  const lost = rs.filter(r => r.end === 'dead' || r.end === 'stall');
  const reach = {}, dieAt = {};
  for (const r of rs) {
    for (let k = 1; k <= r.depth; k++) reach[k] = (reach[k] || 0) + 1;
  }
  for (const r of lost) dieAt[r.depth] = (dieAt[r.depth] || 0) + 1;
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

  // 选择构成：解释各策略为什么不同
  const pk = {};
  let pkTot = 0;
  for (const r of rs) {
    if (!r.picks) continue;
    for (const k in r.picks) { pk[k] = (pk[k] || 0) + r.picks[k]; pkTot += r.picks[k]; }
  }
  if (pkTot) {
    const name = { item: '装备', mech: '特效', upg: '淬炼', mut: '质变', reforge: '重铸', route: '路线', skip: '跳过' };
    const rows = Object.keys(pk).sort((a, b) => pk[b] - pk[a])
      .map(k => `${name[k] || k} ${(pk[k] / pkTot * 100).toFixed(0)}%`);
    console.log('  选择构成：' + rows.join(' · '));
  }

  // 击杀归因：哪个技能在收人头
  const kb = {};
  let kbTot = 0;
  for (const r of rs) {
    if (!r.killBy) continue;
    for (const k in r.killBy) { kb[k] = (kb[k] || 0) + r.killBy[k]; kbTot += r.killBy[k]; }
  }
  if (kbTot) {
    const rows = Object.keys(kb).sort((a, b) => kb[b] - kb[a]).slice(0, 6)
      .map(k => `${k} ${(kb[k] / kbTot * 100).toFixed(0)}%`);
    console.log('  击杀来源：' + rows.join(' · '));
  }

  // 三档分布
  const tierCnt = { 0: 0, 1: 0, 2: 0, 3: 0 };
  const tierDepth = { 0: [], 1: [], 2: [], 3: [] };
  for (const r of rs) { tierCnt[r.tier || 0]++; (tierDepth[r.tier || 0] || tierDepth[0]).push(r.depth); }
  const tierStr = [1, 2, 3].map(t => {
    const arr = tierDepth[t] || [];
    const avg = arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1) : '-';
    return `${t}档 ${tierCnt[t]}局(${(tierCnt[t] / n * 100).toFixed(0)}%) 均深${avg}`;
  }).join(' · ');
  console.log('  档位分布：' + tierStr);

  // 成型 vs 未成型 的胜率对比
  const groups = [
    { k: 'set3', label: '3 件套成型' },
    { k: 'set2', label: '2 件套以上' },
    { k: 'master', label: '流派精通' }
  ];
  const lines = [];
  for (const gr of groups) {
    const on = rs.filter(r => gr.k === 'set2' ? r.set2 : gr.k === 'set3' ? r.set3 : !!r.master);
    const off = rs.filter(r => gr.k === 'set2' ? !r.set2 : gr.k === 'set3' ? !r.set3 : !r.master);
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
      depth: arr.reduce((a, r) => a + r.depth, 0) / arr.length,
      n: arr.length
    };
  }

  return {
    label, n,
    winRate: wins / n,
    avgDepth: +avgD.toFixed(3),
    avgTime: +avgT.toFixed(1),
    avgLevel: +avgLv.toFixed(3),
    synAvg: +synAvg.toFixed(3),
    awakeRate: awakeN / n,
    styleRate: styleN / n,
    masterRate: masterN / n,
    set3Rate: rs.filter(r => r.set3).length / n,
    set2Rate: rs.filter(r => r.set2).length / n,
    // 标准差：给基线对比算标准误用，避免把随机波动当成"数值变了"
    sdDepth: +sd(r => r.depth).toFixed(3),
    sdTime: +sd(r => r.time).toFixed(1),
    sdLevel: +sd(r => r.level).toFixed(3),
    ends,
    picks: pk, picksTot: pkTot,
    killBy: kb, killTot: kbTot,
    perStyle,
    death: { die: dieAt, reach }
  };
}

/* ---------- 策略清单 ---------- */
const MODES = [
  { k: 'smart',  label: '规划流派（开局定目标，一路凑）' },
  { k: 'set',    label: '凑套装（优先同套装件）' },
  { k: 'power',  label: '只看战力（只按战力差挑装备）' },
  { k: 'random', label: '随机三选一（10% 概率跳过）' },
  { k: 'legendary', label: '只选传奇（无脑拿橙色）' },
  { k: 'atkonly', label: '只堆输出（从不选生存）' },
  { k: 'dumb',   label: '无脑（从不拿装备）' }
];

/* ---------- 参数 ---------- */
function parseArgs(argv) {
  const a = argv.slice();
  const num = a.find(x => /^\d+$/.test(x));
  const N = +(num || 60);
  const opt = { N, modes: MODES.map(m => m.k), dt: REAL_DT, seed: 5, baseline: null, json: null, fast: false, force: false };
  const val = (name) => { const i = a.indexOf(name); return i >= 0 ? a[i + 1] : undefined; };
  const mi = a.indexOf('--mode');
  if (mi >= 0 && a[mi + 1]) {
    const want = a[mi + 1].split(',').map(s => s.trim()).filter(Boolean);
    const bad = want.filter(k => !MODES.some(m => m.k === k));
    if (bad.length) throw new Error(`未知策略：${bad.join(', ')}（可选：${MODES.map(m => m.k).join(', ')}）`);
    opt.modes = want;
  }
  if (a.indexOf('--fast') >= 0) { opt.dt = FAST_DT; opt.fast = true; }
  const dtv = val('--dt');
  if (dtv != null) {
    const v = +dtv;
    if (!(v > 0 && v <= 0.1)) throw new Error('--dt 需在 (0, 0.1] 之间');
    opt.dt = v; opt.fast = v === FAST_DT;
  }
  const sv = val('--seed');
  if (sv != null) opt.seed = +sv || 0;
  const bi = a.indexOf('--baseline');
  if (bi >= 0) opt.baseline = a[bi + 1] || 'check';
  const jv = val('--json');
  if (jv) opt.json = jv;
  if (a.indexOf('--force') >= 0) opt.force = true;
  return opt;
}

/* ---------- 输出 ---------- */
function report(res, runs, opt, elapsedMs, meta) {
  console.log('\n===== 对比 =====');
  for (const m of MODES) {
    const r = res[m.k];
    if (!r) continue;
    console.log(`${m.label.padEnd(24)} 通关 ${(r.winRate * 100).toFixed(0).padStart(3)}%  深度 ${r.avgDepth.toFixed(1).padStart(5)}  时长 ${(r.avgTime / 60).toFixed(1).padStart(5)} 分钟`);
  }
  console.log(`耗时 ${(elapsedMs / 1000).toFixed(1)}s · 步长 ${dtLabel(opt.dt)}s${opt.fast ? '（快速模式，与真实游戏不一致）' : ''}`);
  if (opt.json) {
    require('fs').writeFileSync(opt.json, JSON.stringify({ opt, res, runs }, null, 1));
    console.log(`逐局数据已导出：${opt.json}`);
  }
  if (opt.baseline === 'save') require('./baseline.js').save(res, opt, meta);
  else if (opt.baseline === 'check') require('./baseline.js').check(res, opt, meta);
}

/* ---------- 主 ---------- */
function main() {
  const opt = parseArgs(process.argv.slice(2));
  console.log(`模拟 ${opt.N} 局/模式 · 每层 ${T.killsPerStage} 杀 · ${T.maxDepth} 层上限 · 步长 ${dtLabel(opt.dt)}s${opt.fast ? '（快速模式）' : ''}`);

  const res = {}, runs = {};
  const t0 = Date.now();
  let failed = 0;
  for (const m of MODES) {
    if (!opt.modes.includes(m.k)) continue;
    const arr = [];
    for (let i = 0; i < opt.N; i++) {
      // 单局出错不影响整批：记为失败并继续
      try { arr.push(runOne(i * 11 + opt.seed, m.k, opt)); }
      catch (e) { failed++; if (failed <= 3) console.error(`  ! 第 ${i} 局（${m.k}）异常：${e.message}`); }
    }
    runs[m.k] = arr;
    res[m.k] = summarize(arr, m.label);
  }
  if (failed) console.log(`\n⚠️ ${failed} 局异常被跳过`);
  report(res, runs, opt, Date.now() - t0, { failed, runner: 'sim.js' });
}

if (require.main === module) main();
module.exports = { runOne, summarize, report, parseArgs, MODES, chooseByStrategy, REAL_DT, FAST_DT, TIME_CAP };
