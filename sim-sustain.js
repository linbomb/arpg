/* ============================================================
   续航对照测试台 v2（sim-sustain.js）
   ------------------------------------------------------------
   回答两个问题：
     A 探针口径：同样的 60 秒时间窗里，每种续航各挡掉/回掉多少伤害（可比）
     B 寿命口径：真的会死的情况下，能站多久（续航的"持续时间"）

   为什么要两个口径：只测寿命时，活得越久的 build 越会拖到怪群更密的时段，
   承伤/s 天然更高，不能直接横向比；只测探针又看不出"会不会猝死"。

   木桩场的控制条件：
     · 冻结等级（xpNeed=1e9）—— 排除升级成长差异
     · 冻结层进度（stageTime 归零 / killsNeed=1e9）—— 不触发层超时流失与狂暴
     · 不进三选一 —— 只测机制，不测运气
     · 同种子同件数 —— 唯一变量是"哪种续航"
   探针口径用"濒死即补满并计数"实现，不抬高生命上限，
   因此 hitCapPct（单击封顶 45%）与 healRateCap（秒疗封顶 1.7%）照常生效。

   两种代价口径：
     --cost real  机制自带负面代价生效（真实手感）
     --cost free  临时清空 MECHANICS[].cost（只看机制裸效果）
   两者之差 = 代价设计是否合理

   用法：node sim-sustain.js [--probe 60] [--mortal 180] [--depths 5,10,15,20,25,30]
        [--n 1,2,3,5] [--seeds 4] [--cost real,free] [--combos] [--json out.json]
   ============================================================ */
const E = require(arg0());
function arg0(){const i=process.argv.indexOf('--engine');return i>=0?process.argv[i+1]:'./engine.js';}
const T = E.DATA.TUNE;
const DT = 1 / 60;
const SURV = ['lifesteal', 'shield', 'regen', 'thorns', 'guard'];
const MNAME = { lifesteal: '吸血', shield: '护盾', regen: '再生', thorns: '荆棘', guard: '铁壁', none: '无续航' };

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const PROBE = parseFloat(arg('probe', 60));
const MORTAL = parseFloat(arg('mortal', 180));
const WARM = 8;
const DEPTHS = arg('depths', '5,10,15,20,25,30').split(',').map(Number);
const NS = arg('n', '1,2,3,5').split(',').map(Number);
const SEEDS = parseInt(arg('seeds', 4), 10);
const COSTS = arg('cost', 'real,free').split(',');
const WANT_COMBOS = argv.includes('--combos');

/* ---------- 每层的典型等级 ---------- */
/* 冻在 1 级去测深度 30 是没有意义的（血量曲线必然把玩家碾过去）。
   这里按引擎自己的成长公式反推：累计击杀 → 累计经验 → 按 xpNeed×1.95 逐级消耗。
   校验：基线里 smart 策略 avgDepth 20.5 对应 avgLevel 7.68，本函数给出 8。 */
function expectedLevel(depth) {
  let xp = 24 * 2.4, need = 8, level = 1;      // 第 1 层固定 24 杀（newGame 里的 killsNeed）
  for (let d = 1; d < depth; d++) {
    const nd = d + 1;
    const ramp = nd === 2 ? 0.62 : (nd === 3 ? 0.82 : 1);
    const k = Math.max(16, Math.round(T.killsPerStage * (1 + (nd - 1) * T.killsGrow) * ramp));
    xp += k * 2.4;                       // EKINDS 经验均值（虫1/尸2/蝠2/石4/魂3）
    while (xp >= need) { xp -= need; level++; need = Math.round(need * T.xpNeedGrow); }
  }
  return level;
}
const LEVEL_MODE = arg('level', 'auto');   // auto = 按层标定，数字 = 固定等级
const LV_AT = {};
for (const d of DEPTHS) LV_AT[d] = LEVEL_MODE === 'auto' ? expectedLevel(d) : parseInt(LEVEL_MODE, 10);
console.log('等级标定（auto）：' + DEPTHS.map(d => `深度${d}→${LV_AT[d]}级`).join('  '));

function makeGame(mechs, depth, seed) {
  const g = E.newGame(seed);
  g.perk = null; g.perkFx = null; g.perkPending = false; g.perkChoices = null;
  g.choosing = false; g.paused = false; g.noFx = true;
  g._surv = { heal: {}, shield: {}, raw: {}, taken: {}, absorb: {}, blocked: {}, dodge: {}, guard: {}, clamp: {}, healCut: {}, dealt: 0 };
  g.mechLv = {};
  for (const k in mechs) g.mechLv[k] = mechs[k];
  g.level = LV_AT[depth] || 1;           // 按层标定基础盘（lvBonus 与护盾成长都吃这个）
  g.xpNeed = 1e9; g.xp = 0;              // 之后不再升级，保证同层同等级
  E.recalc(g);
  g.player.hp = g.player.maxHp;
  g.depth = depth; g.kills = 0; g.killsNeed = 1e9; g.stageTime = 0; g.enrage = 0;
  g.paused = false; g.over = false;
  E.recalc(g);
  return g;
}
const sum = (o) => Object.values(o || {}).reduce((a, x) => a + x.amt, 0);
const cnt = (o) => Object.values(o || {}).reduce((a, x) => a + x.n, 0);
const snap = (g) => { const s = g._surv; return {
  raw: sum(s.raw), taken: sum(s.taken), absorb: sum(s.absorb), blocked: sum(s.blocked),
  heal: sum(s.heal), shield: sum(s.shield), clamp: sum(s.clamp), healCut: sum(s.healCut),
  rawN: cnt(s.raw), clampN: cnt(s.clamp), cutN: cnt(s.healCut), hp: g.player.hp, kills: g.killsTotal }; };
const D = (a, b, k) => b[k] - a[k];

function baseStats(mechs, depth, seed) {
  const g = makeGame(mechs, depth, seed);
  return { maxHp: Math.round(g.player.maxHp), atk: Math.round(g.player.atk), dr: Math.round(g.res.dr * 100), shieldMax: Math.round(g.res.shieldMax) };
}

/* ---------- A 探针：固定窗口，无限命木桩 ---------- */
/* 血量掉到 12% 就补满并计数。注意单击封顶是 45% 上限，12% 这条线会被一次爆发直接
   穿到 0，所以这里同时把"已经判死"的那一帧也接回来重新计次——否则该局统计窗口会变成
   0 秒，把均值炸成百万级。maxHp 不改，因此 hitCapPct / healRateCap 照常生效。 */
function probe(mechs, depth, seed, dur) {
  const g = makeGame(mechs, depth, seed);
  let a0 = null, refills = 0, maxOn = 0;
  while (g.time < dur) {
    g.stageTime = 0; g.killsNeed = 1e9; g.enrage = 0;
    if (g.choosing) { g.choosing = false; g.choices = null; g.paused = false; }
    if (g.over) { g.over = false; g.overReason = null; g.paused = false; g.win = false; }
    E.step(g, DT);
    if (g.enemies.length > maxOn) maxOn = g.enemies.length;
    if (!a0 && g.time >= WARM) a0 = snap(g);
    if (g.player.hp <= g.player.maxHp * 0.12) { refills++; g.player.hp = g.player.maxHp; g.res.shield = 0; g.guardUsed = false; }
  }
  const a = a0 || { raw: 0, taken: 0, absorb: 0, blocked: 0, heal: 0, shield: 0, clamp: 0, healCut: 0, rawN: 0, clampN: 0, cutN: 0, hp: g.player.maxHp, kills: 0 };
  const b = snap(g);
  const tw = Math.max(1e-6, g.time - WARM);
  const heal = D(a, b, 'heal'), cut = D(a, b, 'healCut');
  return {
    win: +tw.toFixed(0), refills, refillsPs: +(refills / tw).toFixed(3),
    rawInPs: +(D(a, b, 'raw') / tw).toFixed(1),        // 封顶后仍要挨的
    beforeCapPs: +((D(a, b, 'raw') + D(a, b, 'clamp')) / tw).toFixed(1),
    takenPs: +(D(a, b, 'taken') / tw).toFixed(1),
    healPs: +(heal / tw).toFixed(1), shldPs: +(D(a, b, 'shield') / tw).toFixed(1),
    drPs: +(D(a, b, 'blocked') / tw).toFixed(1),
    wantHealPs: +((heal + cut) / tw).toFixed(1),        // 本该回多少
    cutPs: +(cut / tw).toFixed(1),
    cutPct: heal + cut > 0 ? Math.round(cut / (heal + cut) * 100) : 0,
    hitsPs: +(D(a, b, 'rawN') / tw).toFixed(2), clampPs: +(D(a, b, 'clampN') / tw).toFixed(2),
    killPs: +(D(a, b, 'kills') / tw).toFixed(2), onScreen: maxOn,
    netPs: +((heal + D(a, b, 'shield') + D(a, b, 'blocked') - D(a, b, 'raw') - D(a, b, 'clamp') * 0) / tw).toFixed(1)
  };
}

/* ---------- B 寿命：真的会死 ---------- */
function mortal(mechs, depth, seed, dur) {
  const g = makeGame(mechs, depth, seed);
  let minHp = 1;
  while (g.time < dur) {
    g.stageTime = 0; g.killsNeed = 1e9; g.enrage = 0;
    if (g.choosing) { g.choosing = false; g.choices = null; g.paused = false; }
    if (g.over) break;
    E.step(g, DT);
    if (!g.over) { const pc = g.player.hp / Math.max(1, g.player.maxHp); if (pc < minHp) minHp = pc; }
  }
  return { t: +g.time.toFixed(1), dead: g.over ? (g.overReason || 'dead') : null,
    deathAt: g.over ? +g.time.toFixed(1) : null, minHpPct: Math.round(minHp * 100) };
}

/* ---------- 代价开关 ---------- */
const SNAP = {}; for (const k in E.DATA.MECHANICS) SNAP[k] = Object.assign({}, E.DATA.MECHANICS[k].cost);
const setCost = (mode) => { for (const k in E.DATA.MECHANICS) E.DATA.MECHANICS[k].cost = mode === 'free' ? {} : Object.assign({}, SNAP[k]); };

const label = (l) => l.includes('x') && MNAME[l.split('x')[0]] ? MNAME[l.split('x')[0]] + '×' + l.split('x')[1] : (MNAME[l] || l);
const med = (v) => { v = v.filter(x => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
const avg = (v) => { v = v.filter(x => x != null); return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : null; };

const RESULT = {};
for (const cost of COSTS) {
  setCost(cost);
  RESULT[cost] = {};
  for (const depth of DEPTHS) {
    const builds = [['none', {}]];
    for (const n of NS) for (const m of SURV) builds.push([`${m}x${n}`, { [m]: n }]);
    if (WANT_COMBOS && cost === 'real') for (const c of [['regen+lifesteal', { regen: 2, lifesteal: 1 }], ['shield+guard', { shield: 2, guard: 1 }], ['五样各1', { lifesteal: 1, shield: 1, regen: 1, thorns: 1, guard: 1 }]]) builds.push(c);
    const rows = builds.map(([l, mechs]) => {
      const pr = [], mo = [];
      let st = null;
      for (let s = 0; s < SEEDS; s++) { const sd = 1000 + s * 37 + depth * 7; pr.push(probe(mechs, depth, sd, PROBE)); mo.push(mortal(mechs, depth, sd, MORTAL)); if (!st) st = baseStats(mechs, depth, sd); }
      const deaths = mo.filter(r => r.dead).length;
      const dts = mo.map(r => r.deathAt);
      return { label: l, mechs, ...st, deaths, seeds: SEEDS,
        deathMed: med(dts), surviveAll: deaths === 0 ? MORTAL : null,
        minDeath: dts.filter(x => x != null).sort((a, b) => a - b)[0] ?? null,
        minHp: med(mo.map(r => r.minHpPct)), ...Object.fromEntries(Object.entries(pr[0]).map(([k]) => [k, avg(pr.map(r => r[k]))])) };
    });
    RESULT[cost][depth] = rows;

    const b = rows[0];
    console.log(`\n════ 代价=${cost} · 深度 ${depth} ════  （基准无续航：探针承伤 ${b.rawInPs}/s，寿命 ${b.deathMed != null ? b.deathMed + 's' : '≥' + MORTAL + 's'}）`);
    console.log('build        生命 攻 减伤%  承伤/s 护盾/s 回血/s 应回/s 浪费%  挡伤/s  补满次/60s   寿命中位      死亡率 最低血%  击杀/s 同屏');
    for (const r of rows) {
      const life = r.deathMed != null ? `${r.deathMed}s` : `≥${MORTAL}s`;
      const g = r.deathMed != null && b.deathMed != null ? `(${r.deathMed >= b.deathMed ? '+' : ''}${(r.deathMed - b.deathMed).toFixed(0)})` : r.deathMed == null ? '(∞)' : `(${(r.deathMed - b.deathMed).toFixed(0)})`;
      console.log(
        label(r.label).padEnd(12) + String(r.maxHp).padStart(5) + String(r.atk).padStart(4) + String(r.dr).padStart(6) + '  ' +
        String(r.rawInPs).padStart(7) + String(r.shldPs).padStart(8) + String(r.healPs).padStart(7) + String(r.wantHealPs).padStart(7) + String(r.cutPct + '%').padStart(6) + ' ' +
        String(r.drPs).padStart(7) + '   ' + String(r.refills).padStart(6) + '        ' +
        (life + g).padStart(12) + '   ' + `${r.deaths}/${r.seeds}`.padStart(6) + String(r.minHp).padStart(8) + '  ' +
        String(r.killPs).padStart(7) + String(r.onScreen).padStart(6));
    }
  }
  /* 边际收益 */
  console.log(`\n---- 每加一件的边际收益（${cost}，寿命中位秒；+N 相对无续航）----`);
  for (const depth of DEPTHS) {
    const rows = RESULT[cost][depth]; const b = rows[0];
    const bt = b.deathMed != null ? b.deathMed : MORTAL;
    console.log(`深度${String(depth).padStart(3)} 基准${bt.toFixed(0)}s  ` + SURV.map(m => {
      const seq = NS.map(n => { const r = rows.find(x => x.label === `${m}x${n}`); return r && r.deathMed != null ? (r.deathMed - bt).toFixed(0) : '+' + Math.round(MORTAL - bt); });
      const rf = NS.map(n => { const r = rows.find(x => x.label === `${m}x${n}`); return r ? r.refills : '-'; });
      return `${MNAME[m]} 寿[${seq.join('→')}] 补[${rf.join('→')}]`;
    }).join('  '));
  }
}
setCost('real');
if (arg('json', null)) { require('fs').writeFileSync(arg('json'), JSON.stringify(RESULT, null, 1)); console.log(`\n已导出 ${arg('json')}`); }
