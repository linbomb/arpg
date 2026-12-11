/* ============================================================
   深渊打宝 · 引擎（纯逻辑，无 DOM，可 Node 模拟）
   ------------------------------------------------------------
   设计三原则：
   1. 数据驱动：机制/触发/升级全在 DATA 里，规则只做解释
   2. 协同优先：装备给「机制」，升级强化「已有机制」，技能烧「机制产出的资源」
   3. 强力稀有：机制分三档，tier3 掉落率极低，避免无脑赢
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ArpgEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 武器外观分类 ----------------
     决定普攻表现：近战挥砍 / 法杖放法球 / 弓弩射箭 / 火枪弹丸 / 投掷飞刀 */
  const WEAPON_KIND = {
    w12:'staff', w13:'staff', w23:'staff',
    w14:'bow',   w15:'bow',
    w16:'gun',
    w17:'throw'
  };
  function weaponKind(g) {
    const it = g && g.gear && g.gear.weapon;
    return (it && WEAPON_KIND[it.img]) || 'melee';
  }

  /* ---------------- 工具 ---------------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const dist = (a, b) => { const dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); };

  /* ============================================================
     数据层
     ============================================================ */
  const RARITY = [
    { k: 'common', name: '普通', color: '#9a9aa4', affix: 1, mechBonus: 0,    mechChance: 0.00 },
    { k: 'magic',  name: '魔法', color: '#5a9ae0', affix: 2, mechBonus: 0.15, mechChance: 0.55 },
    { k: 'rare',   name: '稀有', color: '#e0c050', affix: 3, mechBonus: 0.35, mechChance: 0.88 },
    { k: 'legend', name: '传说', color: '#e08030', affix: 4, mechBonus: 0.60, mechChance: 1.00 }
  ];

  /* 诅咒：稀有以上装备有概率带代价，换更高属性 */
  const CURSES = [
    { id: 'frail',   name: '脆弱',   desc: '最大生命 -30%',  mul: { hp: -30 } },
    { id: 'heavy',   name: '沉重',   desc: '移速 -25%',      mul: { speed: -25 } },
    { id: 'fragile', name: '易碎',   desc: '受到伤害 +28%',  mul: { dr: -28 } },
    { id: 'slow',    name: '迟滞',   desc: '攻速 -22%',      mul: { aspeed: -22 } },
    { id: 'blind',   name: '盲目',   desc: '攻击范围 -25%',  mul: { range: -25 } },
    { id: 'greedy',  name: '贪婪',   desc: '金币 +70%，最大生命 -18%', mul: { hp: -18 }, bonus: { gold: 70 } }
  ];

  /* 触发条件 */
  const TRIGGERS = {
    onHit:  { name: '击中时', w: 30 },
    onCrit: { name: '暴击时', w: 22 },
    onKill: { name: '击杀时', w: 20 },
    onHurt: { name: '受击时', w: 18 },
    onTick: { name: '每3秒',  w: 10 }
  };

  /* 机制池：tier 越高越稀有、越强 */
  /* ---- 武器流派：决定攻击形态（核心玩法）---- */
  const WEAPONS = {
    slash:     { id:'slash',     name:'斩击', icon:'🗡', range:60,  interval:0.55, mult:1.15, desc:'近身扇形连斩，快而稳' },
    whirl:     { id:'whirl',     name:'旋风', icon:'🌀', range:66,  interval:0.70, mult:0.90, desc:'360° 旋斩，贴脸清场' },
    meteor:    { id:'meteor',    name:'陨石', icon:'☄', range:150, interval:1.35, mult:2.20, desc:'天降陨石，大范围重击' },
    swordRain: { id:'swordRain', name:'剑雨', icon:'⚔', range:150, interval:1.05, mult:1.30, desc:'万剑落下，多段覆盖' },
    dagger:    { id:'dagger',    name:'飞刀', icon:'🔪', range:175, interval:0.66, mult:1.60, desc:'直线飞刀，穿透成排' },
    lightning: { id:'lightning', name:'雷电', icon:'⚡', range:140, interval:0.68, mult:1.35, desc:'链式闪电，跳 3 目标' }
  };
  const WEAPON_IDS = Object.keys(WEAPONS);

  /* ============================================================
     施法动作系统：每个动作 = 若干关键帧（相对朝向的武器角度 + 身体姿态）
     播放新动作时以「当前姿态」为起点，保证任意技能顺序都连贯（不会瞬间回正）
     ============================================================ */
  const POSE_IDLE = { ang: -0.45, rot: 0, lunge: 0, sx: 1, sy: 1 };
  const ACTIONS = {
    // 普攻三连：左挥 → 右挥 → 上撩横扫（每次的起点=上一次的收招位）
    // 规则：普攻一次只挥一下 —— atk0/atk1/atk2 各自只有 1 个 hit 标记，三连换的是形状不是段数
    atk0: { dur: 0.21, keys: [
      { ang:  0.92, rot:  0.14, lunge:  0, sx: 1.04, sy: 0.96, ez: 2 },   // 起手：迅速拉到大后摆
      { ang: -1.08, rot: -0.16, lunge:  9, sx: 0.95, sy: 1.06, ez: 3, hit: 1 },   // 出手：加速劈过，命中瞬间最快
      { ang: -0.72, rot: -0.03, lunge:  1, sx: 1.00, sy: 1.00, ez: 2 } ] },  // 收招：减速停稳
    atk1: { dur: 0.21, keys: [
      { ang: -0.86, rot: -0.13, lunge:  0, sx: 1.03, sy: 0.97, ez: 2 },
      { ang:  1.00, rot:  0.16, lunge:  9, sx: 0.95, sy: 1.06, ez: 3, hit: 1 },
      { ang:  0.62, rot:  0.02, lunge:  1, sx: 1.00, sy: 1.00, ez: 2 } ] },
    atk2: { dur: 0.25, keys: [
      { ang:  0.78, rot:  0.10, lunge: -1, sx: 1.03, sy: 0.97, ez: 2 },
      { ang: -1.48, rot: -0.20, lunge: 11, sx: 0.94, sy: 1.07, ez: 3, hit: 1 },
      { ang:  0.35, rot: -0.02, lunge:  1, sx: 1.00, sy: 1.00, ez: 2 } ] },   // 收招停在右侧，下一次左挥衔接更顺
    // 枪矛三连（长柄武器专属）：突刺 → 回抽横扫 → 上挑回旋，像舞枪
    spear0: { dur: 0.23, keys: [
      { ang:  0.92, rot:  0.06, lunge: -7, sx: 0.96, sy: 1.06 },
      { ang: -0.08, rot: -0.04, lunge: 20, sx: 1.10, sy: 0.92 },
      { ang:  0.15, rot:  0.00, lunge:  4, sx: 1.02, sy: 0.99 } ] },
    spear1: { dur: 0.26, keys: [
      { ang:  1.10, rot:  0.10, lunge: -4, sx: 0.98, sy: 1.04 },
      { ang: -1.50, rot: -0.22, lunge:  9, sx: 1.06, sy: 0.95 },
      { ang: -0.90, rot: -0.06, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    spear2: { dur: 0.27, keys: [
      { ang: -0.95, rot: -0.08, lunge:  0, sx: 0.97, sy: 1.05 },
      { ang:  1.50, rot:  0.26, lunge:  7, sx: 1.05, sy: 1.08 },
      { ang:  0.90, rot:  0.06, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    // 双刀三连：左手快刺 → 右手快刺 → 交叉上撩
    twin0: { dur: 0.17, keys: [
      { ang:  0.30, rot:  0.05, lunge: -2, sx: 0.98, sy: 1.03 },
      { ang: -0.28, rot: -0.06, lunge: 13, sx: 1.05, sy: 0.97 },
      { ang: -0.72, rot: -0.04, lunge:  2, sx: 1.00, sy: 1.00 } ] },   // 收在左侧
    twin1: { dur: 0.17, keys: [
      { ang: -0.55, rot: -0.04, lunge: -2, sx: 0.98, sy: 1.03 },
      { ang:  0.42, rot:  0.06, lunge: 13, sx: 1.05, sy: 0.97 },
      { ang:  0.62, rot:  0.03, lunge:  2, sx: 1.00, sy: 1.00 } ] },   // 收在右侧
    twin2: { dur: 0.24, keys: [
      { ang:  0.45, rot:  0.05, lunge:  0, sx: 1.02, sy: 0.98 },
      { ang: -1.35, rot: -0.18, lunge:  9, sx: 0.96, sy: 1.06 },
      { ang:  0.05, rot: -0.02, lunge:  1, sx: 1.00, sy: 1.00 } ] },   // 收在中路

    // 重武器三连：劈 → 横抡 → 回旋砸
    heavy0: { dur: 0.30, keys: [
      { ang:  1.88, rot:  0.24, lunge: -4, sx: 0.96, sy: 1.09 },
      { ang: -0.42, rot: -0.18, lunge: 13, sx: 1.07, sy: 0.90 },
      { ang: -0.85, rot: -0.06, lunge:  1, sx: 1.00, sy: 1.00 } ] },   // 收在左下
    heavy1: { dur: 0.30, keys: [
      { ang: -0.60, rot: -0.10, lunge: -2, sx: 0.99, sy: 1.02 },
      { ang:  1.62, rot:  0.20, lunge: 10, sx: 1.05, sy: 0.94 },
      { ang:  1.10, rot:  0.06, lunge:  1, sx: 1.00, sy: 1.00 } ] },   // 收在右上
    heavy2: { dur: 0.32, keys: [
      { ang:  1.05, rot:  0.10, lunge: -2, sx: 0.97, sy: 1.04 },
      { ang: -1.55, rot: -0.24, lunge: 12, sx: 1.08, sy: 0.90 },
      { ang:  0.20, rot: -0.04, lunge:  1, sx: 1.00, sy: 1.00 } ] },   // 收在中路

    // 突进/冲锋：压低重心前冲，武器前指
    thrustRun: { dur: 0.30, keys: [
      { ang:  0.70, rot: -0.24, lunge: -4, sx: 0.92, sy: 1.09, ez: 2 },   // 蓄力：压低重心后撤
      { ang: -0.12, rot:  0.14, lunge: 16, sx: 1.10, sy: 0.92, ez: 3 },   // 爆发前冲，武器前指
      { ang: -0.38, rot:  0.00, lunge:  2, sx: 1.00, sy: 1.00, ez: 2 } ] },
    // 连斩：左右快挥三次（中段匀速穿过，不在每次换向时顿住）
    // hit 标记 = 一刀落下的时刻，刀光与伤害都跟着这里，不再手写 delay
    flurry: { dur: 0.44, keys: [
      { ang:  0.80, rot:  0.13, lunge:  2, sx: 1.04, sy: 0.96, ez: 2 },
      { ang: -1.00, rot: -0.13, lunge:  9, sx: 0.97, sy: 1.04, ez: 1, hit: 1 },
      { ang:  1.00, rot:  0.13, lunge: 10, sx: 0.97, sy: 1.04, ez: 1, hit: 1 },
      { ang: -0.95, rot: -0.11, lunge:  8, sx: 0.98, sy: 1.03, ez: 1, hit: 1 },
      { ang: -0.60, rot: -0.02, lunge:  1, sx: 1.00, sy: 1.00, ez: 2 } ] },
    // 旋转类（旋风斩/飞刀风暴/冰霜新星）：武器绕身一圈（加速起转 → 匀速 → 减速收势）
    spin: { dur: 0.52, keys: [
      { ang: -0.32, rot:  1.5708, lunge:  2, sx: 1.05, sy: 0.96, ez: 3 },
      { ang: -0.28, rot:  4.7124, lunge:  3, sx: 1.07, sy: 0.95, ez: 1 },
      { ang: -0.45, rot:  6.2832, lunge:  0, sx: 1.00, sy: 1.00, ez: 2 } ] },
    // 剑舞/千刃：一圈切成四分之三圈落一刀，4 个 hit 标记 = 4 刀，整圈铺满不再只有前半有刀光
    bladeDance: { dur: 0.56, keys: [
      { ang: -0.30, rot:  1.5708, lunge:  2, sx: 1.05, sy: 0.96, ez: 3, hit: 1 },   // 起转慢
      { ang: -0.30, rot:  3.1416, lunge:  3, sx: 1.06, sy: 0.95, ez: 1, hit: 1 },
      { ang: -0.30, rot:  4.7124, lunge:  3, sx: 1.06, sy: 0.95, ez: 1, hit: 1 },
      { ang: -0.34, rot:  6.2832, lunge:  2, sx: 1.04, sy: 0.97, ez: 2, hit: 1 },   // 收势减速
      { ang: -0.45, rot:  6.2832, lunge:  0, sx: 1.00, sy: 1.00, ez: 2 } ] },
    // 震地：举高后砸下
    slam: { dur: 0.34, keys: [
      { ang: -1.55, rot: -0.12, lunge: -2, sx: 0.97, sy: 1.10 },
      { ang:  0.30, rot:  0.16, lunge:  9, sx: 1.06, sy: 0.88 },
      { ang: -0.35, rot:  0.02, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    // 重劈：大后摆 → 猛劈
    heavyChop: { dur: 0.36, keys: [
      { ang:  1.90, rot:  0.26, lunge: -3, sx: 0.96, sy: 1.08 },
      { ang: -0.55, rot: -0.20, lunge: 12, sx: 1.07, sy: 0.94 },
      { ang: -0.50, rot: -0.02, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    // 直刺/贯穿：后拉 → 直刺
    thrust: { dur: 0.26, keys: [
      { ang:  0.75, rot: -0.10, lunge: -4, sx: 0.97, sy: 1.05 },
      { ang: -0.05, rot:  0.08, lunge: 16, sx: 1.08, sy: 0.94 },
      { ang: -0.30, rot:  0.00, lunge:  2, sx: 1.00, sy: 1.00 } ] },
    // 快刺（背刺/毒刃）：短促出手
    stab: { dur: 0.17, keys: [
      { ang:  0.35, rot: -0.06, lunge: -2, sx: 0.98, sy: 1.03 },
      { ang: -0.12, rot:  0.06, lunge: 11, sx: 1.05, sy: 0.97 },
      { ang: -0.30, rot:  0.00, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    // 射击：后坐
    shoot: { dur: 0.15, keys: [
      { ang: -0.20, rot: -0.04, lunge: -5, sx: 1.03, sy: 0.98 },
      { ang: -0.45, rot:  0.02, lunge:  1, sx: 1.00, sy: 1.00 } ] },
    // 连射/散弹：三次后坐
    shoot3: { dur: 0.30, keys: [
      { ang: -0.20, rot: -0.05, lunge: -5, sx: 1.03, sy: 0.98 },
      { ang: -0.45, rot:  0.01, lunge:  0, sx: 1.00, sy: 1.00 },
      { ang: -0.22, rot: -0.05, lunge: -5, sx: 1.03, sy: 0.98 },
      { ang: -0.45, rot:  0.01, lunge:  0, sx: 1.00, sy: 1.00 },
      { ang: -0.24, rot: -0.04, lunge: -4, sx: 1.02, sy: 0.99 },
      { ang: -0.45, rot:  0.00, lunge:  0, sx: 1.00, sy: 1.00 } ] },
    // 施法（箭雨/陨石/火球）：举高蓄力 → 落下
    castUp: { dur: 0.40, keys: [
      { ang: -1.45, rot: -0.10, lunge: -3, sx: 0.97, sy: 1.12 },
      { ang: -1.60, rot: -0.14, lunge: -4, sx: 0.96, sy: 1.14 },
      { ang: -0.30, rot:  0.10, lunge:  7, sx: 1.05, sy: 0.95 },
      { ang: -0.45, rot:  0.00, lunge:  0, sx: 1.00, sy: 1.00 } ] },
    // 后跃：整体向后位移
    backstep: { dur: 0.24, keys: [
      { ang: -0.60, rot: -0.06, lunge: -6, sx: 1.04, sy: 0.96 },
      { ang: -0.20, rot:  0.04, lunge: -16, sx: 0.98, sy: 1.02 },
      { ang: -0.45, rot:  0.00, lunge:  0, sx: 1.00, sy: 1.00 } ] }
  };
  // 技能 → 动作类型
  const SKILL_ANIM = {
    dash: 'thrustRun', charge: 'thrustRun', blink: 'backstep',
    flurry: 'flurry',
    storm: 'bladeDance',
    whirlwind: 'spin', bladeStorm: 'spin', frostNova: 'spin',
    quake: 'slam',
    cleave: 'heavyChop', headshot: 'heavyChop',
    pierce: 'thrust', sweep2: 'thrust', arcaneBeam: 'thrust', poisonDart: 'thrust', pierceArrow: 'thrust',
    backstab: 'stab', poison: 'stab', apRound: 'stab',
    scatter: 'shoot3', tripleShot: 'shoot3', fanBlades: 'shoot3',
    arrowRain: 'castUp', fireball: 'castUp'
  };

  // 普攻连招动作：按武器外观（fx）决定「怎么挥」，远程则用射击/施法
  function atkAction(g, av) {
    const it = g.gear && g.gear.weapon;
    const kd = weaponKind(g);
    if (kd !== 'melee') return kd === 'staff' ? 'castUp' : 'shoot';
    const fx = (it && it.fx) || 'thrust';
    const pfx = fx === 'pierce' ? 'spear' : fx === 'twin' ? 'twin' : fx === 'heavy' ? 'heavy' : 'atk';
    return pfx + av;
  }

  /* 关键帧缓动：ez 写在「目标关键帧」上，决定进入该帧的那一段怎么走
     缺省 = smoothstep（起收都缓，适合单段动作）
     1 = 匀速穿过（连段中段不停顿，避免每段都顿一下）
     2 = 先快后慢（起手/收招：迅速到位再慢慢停稳）
     3 = 先慢后快（蓄力到出手：命中瞬间速度最大，打击感更硬） */
  function easeOf(k, ez) {
    if (ez === 1) return k;
    if (ez === 2) return 1 - (1 - k) * (1 - k);
    if (ez === 3) return k * k;
    return k * k * (3 - 2 * k);
  }
  function samplePose(a) {
    const u = Math.max(0, Math.min(1, a.t / a.dur));
    const pts = [a.from].concat(a.keys);
    const n = pts.length - 1;
    const f = u * n, i = Math.min(n - 1, Math.floor(f)), k = f - i;
    const A = pts[i], B = pts[i + 1];
    const e = easeOf(k, B.ez);
    return {
      ang:   A.ang   + (B.ang   - A.ang)   * e,
      rot:   A.rot   + (B.rot   - A.rot)   * e,
      lunge: A.lunge + (B.lunge - A.lunge) * e,
      sx:    A.sx    + (B.sx    - A.sx)    * e,
      sy:    A.sy    + (B.sy    - A.sy)    * e
    };
  }
  // 播放动作：以当前姿态为起点（关键：任意技能连放都不会姿态跳变）
  function playAction(g, p, type) {
    const A = ACTIONS[type];
    if (!A) return;
    const from = p.anim ? samplePose(p.anim) : Object.assign({}, POSE_IDLE);
    p.anim = { type, t: 0, dur: A.dur, from, keys: A.keys };
    p.atkAnim = A.dur;
  }
  function poseOf(p) {
    if (!p || !p.anim) return Object.assign({}, POSE_IDLE);
    return samplePose(p.anim);
  }
  // 每帧推进动作
  // 播完进入「待战状态」guard：武器就停在这次收招的位置（左挥完停左边、右挥完停右边），
  // 不再自动回正；下一击从该架势直接起手。
  function tickAnim(p, dt) {
    if (!p.anim) return;
    p.anim.t += dt;
    if (p.anim.t < p.anim.dur) return;
    if (p.anim.type === 'guard' || p.anim.type === 'idle') return;   // 保持，不回正
    const cur = samplePose(p.anim);
    // 整圈旋转后 2π ≡ 0：归一化，避免下一动作为了对齐数值而反向转一圈
    const TAU = Math.PI * 2;
    cur.rot = ((cur.rot + Math.PI) % TAU + TAU) % TAU - Math.PI;
    p.anim = { type: 'guard', t: 0, dur: 1e9, from: cur, keys: [cur] };
  }

  /* ============================================================
     「挥几下」的唯一来源
     ------------------------------------------------------------
     规则：普攻一次只挥一下（atk0/atk1/atk2 各 1 个 hit）；技能按自己的说明声明多段，
     段数与出手时刻写在动作关键帧的 hit 标记上，刀光/火花/伤害都排到这些时刻，
     改动作节奏时不用再手调一堆 delay。
     ============================================================ */
  // 动作里每一刀的出手时刻（秒，相对动作开始）。pts = [当前姿态] + keys，故段数 = keys.length
  function actionHits(type) {
    const A = ACTIONS[type];
    if (!A) return [];
    const n = A.keys.length;
    const out = [];
    for (let i = 0; i < n; i++) if (A.keys[i].hit) out.push((i + 1) / n * A.dur);
    return out;
  }
  // 取某动作的落刀时刻；技能声明的段数与动作标记数不一致时，按动作总时长均分兜底
  // （宁可刀光密一点，也不要出现「说有 5 刀只砍出 4 刀」这种对不上的情况）
  function swingTimes(type, n) {
    const A = ACTIONS[type];
    const H = actionHits(type);
    if (!A || !H.length) return n ? Array.from({ length: n }, (_, i) => (i + 1) / n * (A ? A.dur : 0.2)) : H;
    if (!n || n === H.length) return H;
    return Array.from({ length: n }, (_, i) => (i + 1) / n * A.dur);
  }
  // 延后执行：按 g.time 计时，顿帧时和动作一起放慢，不会跑在动画前面
  function schedule(g, at, fn) {
    (g.sched || (g.sched = [])).push({ at: g.time + Math.max(0, at), fn });
  }
  /* 多段技能的排程器：返回 hit(at, run) 把每一刀排到它的出手帧。
     伤害归因窗口（_curSkill/_curSrc/_dmgN）跟着那一刀走，否则延迟段会被记到普攻头上，
     技能命中统计也会误报落空；命中数在最后一刀汇总成一次 cast。 */
  function swingCaster(g, times, src, st) {
    let done = 0, landed = 0;
    return function (at, run) {
      schedule(g, at, function () {
        const _sk = g._curSkill, _src = g._curSrc, _n = g._dmgN;
        g._curSkill = src; g._curSrc = src; g._dmgN = 0;
        try { run(); landed += (g._dmgN || 0); }
        finally { g._curSkill = _sk; g._curSrc = _src; g._dmgN = _n; }
        if (++done === times.length) {
          if (st) { st.hits += landed; if (!landed) st.zero++; }
        }
      });
    };
  }

  /* ---- 武器专属辅助：只对特定武器生效，把弱流派拉起来 ---- */
  const WEAPON_MODS = {
    meteorExtra:      { id:'meteorExtra',      name:'陨石分裂', weapon:'meteor',    icon:'☄', desc:'陨石同时砸向 2 个位置' },
    meteorStun:       { id:'meteorStun',       name:'陨石冲击', weapon:'meteor',    icon:'💥', desc:'陨石命中眩晕 0.7 秒' },
    meteorAsh:        { id:'meteorAsh',        name:'陨石余烬', weapon:'meteor',    icon:'🔥', desc:'落点留下 3 秒火海' },
    lightningJump:    { id:'lightningJump',    name:'雷电导引', weapon:'lightning', icon:'⚡', desc:'链式跳跃 +2 次' },
    lightningNoDecay: { id:'lightningNoDecay', name:'雷电过载', weapon:'lightning', icon:'⚡', desc:'链式伤害不再衰减' },
    whirlWide:        { id:'whirlWide',        name:'旋风扩展', weapon:'whirl',     icon:'🌀', desc:'旋风半径 +45%' },
    whirlBleed:       { id:'whirlBleed',       name:'旋风撕裂', weapon:'whirl',     icon:'🩸', desc:'命中叠加流血' }
  };
  const WM_BY_WEAPON = {};
  for (const k in WEAPON_MODS) {
    const m = WEAPON_MODS[k];
    (WM_BY_WEAPON[m.weapon] = WM_BY_WEAPON[m.weapon] || []).push(k);
  }

  /* ---- 机制修饰符：装备只改行为，不改数值 ---- */
  // 词缀池按槽位区分：武器偏攻击形态、护甲偏场地/召唤、饰品偏强化、鞋子偏机动
  const MODS = {
    projectiles: { name:'投射物',   icon:'✚', unit:'',  min:1, max:1, w:1.1, grow:0, slots:['weapon','ring'], desc:'每次攻击额外发射 1 个投射物，等于输出翻倍（最强词条，不随深度膨胀）' },
    range:       { name:'攻击范围', icon:'◎', unit:'%', min:8, max:18, w:1.0, grow:0.02, slots:['weapon','boots'], desc:'攻击距离与命中半径按百分比扩大，站得远、打得广' },
    split:       { name:'分裂目标', icon:'⑂', unit:'',  min:1, max:2, w:1.1, slots:['weapon','ring'], desc:'每次攻击额外命中 1 个附近目标（60% 伤害）' },
    chain:       { name:'弹射次数', icon:'⚡', unit:'',  min:1, max:2, w:1.0, slots:['weapon','ring'], desc:'攻击在敌人之间多弹射 1 次，每跳伤害递减 12%' },
    pierce:      { name:'穿透层数', icon:'➤', unit:'',  min:1, max:2, w:1.0, slots:['weapon','ring'], desc:'沿攻击方向多穿透 1 个敌人（70% 伤害），直线清场' },
    aoe:         { name:'爆炸范围', icon:'✹', unit:'%', min:14, max:32, w:1.0, grow:0.03, slots:['weapon','armor'], desc:'所有范围类效果（爆炸/旋风/分裂扩散）半径扩大' },
    rate:        { name:'攻击频率', icon:'⏱', unit:'%', min:12, max:28, w:1.0, slots:['weapon','ring','boots'], desc:'攻击间隔缩短，出手更快' },
    summon:      { name:'召唤数量', icon:'☠', unit:'',  min:1, max:1, w:0.6, slots:['armor','ring'], desc:'多召唤 1 个仆从，自动攻击附近敌人' },
    mine:        { name:'地雷数量', icon:'◉', unit:'',  min:1, max:2, w:0.8, slots:['armor','boots'], desc:'每次布雷多放 1 颗地雷，踩中范围爆炸' },
    duration:    { name:'持续时间', icon:'⏳', unit:'秒', min:1, max:3, w:0.7, slots:['armor','boots','ring'], desc:'召唤物 / 地雷 / 增益效果的存续时间延长' }
  };
  const MOD_IDS = Object.keys(MODS);

  const MECHANICS = {
    /* ---- tier 1：常见，纯输出/续航 ---- */
    split: {
      id: 'split', name: '分裂', tier: 1, icon: '⑂',
      desc: '攻击额外命中 2 个目标（60% 伤害）',
      cost: { atk: -9 },   // 单体变弱
      up: { name: '分裂强化', desc: '分裂 +1 目标' }
    },
    chain: {
      id: 'chain', name: '弹射', tier: 1, icon: '⚡',
      desc: '命中后弹射到下一个敌人，最多 3 次',
      cost: { atk: -6 },   // 首击变弱
      up: { name: '弹射强化', desc: '弹射 +2 次' }
    },
    pierce: {
      id: 'pierce', name: '穿透', tier: 1, icon: '➤',
      desc: '攻击贯穿范围内所有敌人',
      cost: { range: -10 },// 射程缩短
      up: { name: '穿透强化', desc: '攻击范围 +15' }
    },
    lifesteal: {
      id: 'lifesteal', name: '吸血', tier: 1, icon: '♥',
      desc: '造成伤害的 6% 转为生命',
      cost: { hp: -8 },  // 用血换续航
      up: { name: '嗜血', desc: '吸血 +4%' }
    },
    /* ---- tier 2：中等，有机制感 ---- */
    explode: {
      id: 'explode', name: '爆炸', tier: 2, icon: '✹',
      desc: '命中时在目标周围爆炸（50% 伤害）',
      cost: { aspeed: -6 },// 出手变慢
      up: { name: '爆炸强化', desc: '爆炸范围 +40%，伤害 +20%' }
    },
    shield: {
      id: 'shield', name: '护盾', tier: 2, icon: '⛨',
      desc: '受击时获得 8 点护盾，上限 40',
      cost: { aspeed: -7 },// 负重
      up: { name: '护盾强化', desc: '护盾上限 +50%' }
    },
    regen: {
      id: 'regen', name: '再生', tier: 1, icon: '♻',
      desc: '每秒回复最大生命 3%（叠加），受击后 0.6 秒内暂停',
      cost: { atk: -6 },
      up: { name: '再生强化', desc: '再生 +1.5%/秒' }
    },
    thorns: {
      id: 'thorns', name: '荆棘', tier: 1, icon: '✳',
      desc: '受击反弹 40% 伤害；血越少扎得越狠（残血最高 ×2），反弹掉的血有 15% 化为你的生命',
      cost: { hp: -4 },
      up: { name: '荆棘强化', desc: '反弹 +15%，汲取 +8%' }
    },
    guard: {
      id: 'guard', name: '铁壁', tier: 2, icon: '▣',
      desc: '伤害减免 6%（叠加，上限 45%）；挡掉的伤害会蓄能，攒满 25% 最大生命兑现成一次回血',
      cost: { atk: -5 },
      up: { name: '铁壁强化', desc: '减伤 +4%，蓄能上限 60%' }
    },
    combo: {
      id: 'combo', name: '连击', tier: 2, icon: '✦',
      desc: '暴击累积连击点，满 5 点自动释放连斩',
      cost: { speed: -6 }, // 需要站桩
      up: { name: '连击强化', desc: '连击上限 +3，连斩伤害 +30%' }
    },
    mine: {
      id: 'mine', name: '地雷', tier: 2, icon: '◉',
      desc: '攻击有 30% 概率在脚下埋雷，踩中爆炸',
      cost: { range: -7 }, // 布置受限
      up: { name: '地雷强化', desc: '地雷伤害 +80%' }
    },
    /* ---- tier 3：稀有，改变玩法 ---- */
    summon: {
      id: 'summon', name: '召唤', tier: 3, icon: '☠',
      desc: '击杀时召唤一个帮手（存活 8 秒，自动攻击）',
      cost: { atk: -8 },   // 本体变弱
      up: { name: '召唤强化', desc: '帮手伤害 +60%，存活 +4 秒' }
    },
    whirl: {
      id: 'whirl', name: '旋风', tier: 3, icon: '◎',
      desc: '攻击变为环绕自身一圈，命中所有接触的敌人',
      cost: { crit: -6 },  // 无法精准打击
      up: { name: '旋风强化', desc: '旋风半径 +25%，伤害 +25%' }
    }
  };

  /* tier 掉落权重（稀有机制极难出） */
  const TIER_W = { 1: 69, 2: 22, 3: 9 };

  /* ---- 流派：满足机制组合即成型 ---- */
  // 流派 = 武器形态 + 两件特效配装
  const STYLES = [
    { id: 'slash', name: '斩击流', color: '#ff6a5a', weapon: 'slash', t2: 'explode', t3: 'combo',
      desc: '近身连斩 → 爆炸溅射 → 连击爆发', weak: '怕远程' },
    { id: 'whirl', name: '旋风', color: '#5ce0c8', weapon: 'whirl', t2: 'lifesteal', t3: 'combo',
      desc: '360° 旋斩 → 吸血续航 → 连击爆发', weak: '单体偏弱' },
    { id: 'meteor', name: '陨石', color: '#ffa040', weapon: 'meteor', t2: 'explode', t3: 'split',
      desc: '天降陨石 → 爆炸连锁 → 分裂扩散', weak: '出手慢' },
    { id: 'swordRain', name: '剑雨', color: '#b9a0f0', weapon: 'swordRain', t2: 'split', t3: 'chain',
      desc: '万剑落下 → 分裂扩散 → 弹射连锁', weak: '单体偏弱' },
    { id: 'dagger', name: '飞刀', color: '#8ab4ff', weapon: 'dagger', t2: 'pierce', t3: 'chain',
      desc: '直线穿透 → 贯穿成排 → 弹射连锁', weak: '怕围殴' },
    { id: 'lightning', name: '雷电', color: '#ffd75c', weapon: 'lightning', t2: 'chain', t3: 'combo',
      desc: '链式闪电 → 弹射扩散 → 连击爆发', weak: '跳转受限' }
  ];
  for (const st of STYLES) st.need = [st.weapon, st.t2];

  // 当前 build 档位：0=没核心 1=核心 2=核心+配装A 3=核心+配装A+配装B
  function buildTier(g, styleId) {
    const st = STYLES.find(x => x.id === styleId);
    if (!st) return 0;
    if (!g.gear.weapon || g.weapon !== st.weapon) return 0;
    // 配装 = 任意特效数量（不限定具体机制，鼓励自由搭配）
    let n = 0;
    const lv0 = g.mechLv || {};
    for (const k in lv0) if (lv0[k] > 0) n++;
    if (n >= 2) return 3;
    if (n >= 1) return 2;
    return 1;
  }
  // 玩家当前最高档位（不指定流派）
  function bestTier(g) {
    let best = 0, bestId = null;
    for (const st of STYLES) {
      const t = buildTier(g, st.id);
      if (t > best) { best = t; bestId = st.id; }
    }
    return { tier: best, style: bestId };
  }

  /* ---- 装备命名：前缀按主属性，后缀按稀有度 ---- */
  const PREFIX_BY_STAT = {
    atk:      ['锋利的', '残暴的', '嗜血的', '破军的', '斩钢的'],
    hp:       ['厚重的', '坚韧的', '磐石的', '不朽的', '铁壁的'],
    crit:     ['精准的', '致命的', '锐利的', '鹰眼的'],
    critdmg:  ['狂暴的', '凶煞的', '斩杀的', '暴虐的'],
    aspeed:   ['迅捷的', '疾风的', '灵动的', '疾影的'],
    speed:    ['轻盈的', '疾行的', '追风的', '踏云的']
  };
  const SUFFIX = ['之刃', '之牙', '之怒', '之守护', '之心', '之魂', '之噬', '之歌', '之誓', '之痕'];

  /* ---- 联动：两种机制各至少 1 件 ---- */
  /* 质变：每 5 层给一次「机制进化」，是规则级改变，不是数值加成 */
  const MUTATIONS = {
    split:   { name: '万箭',   icon: '✳', color: '#9adcff', desc: '分裂的弹片会再分裂一次（扇形扩散）' },
    chain:   { name: '无限链', icon: '⚡', color: '#8fd0ff', desc: '弹射 +4 次，且弹射伤害不再衰减' },
    explode: { name: '核爆',   icon: '✸', color: '#ff9a4d', desc: '爆炸半径 +80%，伤害提升到 70%' },
    mine:    { name: '雷区',   icon: '◉', color: '#ff8040', desc: '地雷引爆会连锁引爆附近所有地雷' },
    shield:  { name: '荆棘',   icon: '⛨', color: '#7ee0a0', desc: '护盾破碎时对周围造成最大生命 40% 伤害' }
  };

  const SYNERGY = [
    { id: 'bloodShield', a: 'lifesteal', b: 'shield',    name: '血盾',     desc: '满血时吸血转为护盾' },
    { id: 'shieldBomb',  a: 'shield',    b: 'explode',   name: '盾爆',     desc: '护盾被打破时炸开一圈' },
    { id: 'mineChain',   a: 'mine',      b: 'chain',     name: '雷链',     desc: '弹射引爆沿途地雷' },
    { id: 'bloodPact',   a: 'summon',    b: 'lifesteal', name: '血契',     desc: '召唤物伤害也吸血' },
    { id: 'whirlCombo',  a: 'whirl',     b: 'combo',     name: '旋风斩',   desc: '旋风每命中 +1 连击' },
    { id: 'splitBlast',  a: 'split',     b: 'explode',   name: '连锁爆破', desc: '分裂命中也爆炸' },
    { id: 'pierceMine',  a: 'pierce',    b: 'mine',      name: '穿刺雷',   desc: '穿透路径布下地雷' },
    { id: 'summonBomb',  a: 'summon',    b: 'explode',   name: '自爆仆从', desc: '召唤物消失时爆炸' },
    { id: 'chainCombo',  a: 'chain',     b: 'combo',     name: '雷动',     desc: '弹射每次命中都累积连击' },
    { id: 'mineBlast',   a: 'mine',      b: 'explode',   name: '地爆',     desc: '地雷爆炸半径 +85%' },
    { id: 'pierceSplit', a: 'pierce',    b: 'split',     name: '裂空',     desc: '穿透命中的敌人也会分裂' },
    { id: 'summonShield',a: 'summon',    b: 'shield',    name: '共生',     desc: '护盾上限 +60%' },
    { id: 'whirlPierce', a: 'whirl',     b: 'pierce',    name: '刃风',     desc: '旋风命中 3 个以上时伤害 +50%' }
  ];

  /* ---- 觉醒：同一机制满 4 件 ---- */
  const AWAKEN = {
    split:     { name: '分裂·觉醒', desc: '分裂目标 2→4' },
    chain:     { name: '弹射·觉醒', desc: '弹射伤害不再衰减' },
    pierce:    { name: '穿透·觉醒', desc: '穿透伤害 70%→100%' },
    lifesteal: { name: '吸血·觉醒', desc: '伤害 15% 额外转护盾' },
    explode:   { name: '爆炸·觉醒', desc: '爆炸范围 +50%' },
    shield:    { name: '护盾·觉醒', desc: '护盾上限翻倍' },
    regen:     { name: '再生·觉醒', desc: '再生翻倍且受击不中断' },
    thorns:    { name: '荆棘·觉醒', desc: '反弹翻倍，汲取 +50%' },
    guard:     { name: '铁壁·觉醒', desc: '减伤上限 45%→60%' },
    combo:     { name: '连击·觉醒', desc: '连斩伤害翻倍' },
    mine:      { name: '地雷·觉醒', desc: '地雷引爆时连锁' },
    summon:    { name: '召唤·觉醒', desc: '召唤物永久 + 上限 8' },
    whirl:     { name: '旋风·觉醒', desc: '旋风伤害 +60%' }
  };
  /* 传说品质提高高 tier 概率 */
  const RARITY_TIER_BOOST = [0, 0.04, 0.10, 0.18];

  const BASES = [
    /* 武器 8 种：一把武器 = 一种攻击方式（fx 动作 × 流派射程/节奏）× 一组技能。
       原 25 种里 17 种只是换皮（动作、技能、射程全同），已删；
       以后加武器必须带新的动作或新技能组，不再放同玩法复制品。 */
    { slot: 'weapon', name: '骑士长剑', tag: '突刺', stat: 'atk', v: 8, icon: '🗡', img: 'w02', fx: 'thrust' },   // 斩击·短剑组：突进/连斩/剑舞
    { slot: 'weapon', name: '双持短刀', tag: '连击', stat: 'atk', v: 8, icon: '🗡', img: 'w21', fx: 'twin' },    // 斩击·匕首组：背刺/毒刃/千刃
    { slot: 'weapon', name: '长柄战矛', tag: '贯穿', stat: 'atk', v: 9, icon: '⚔', img: 'w08', fx: 'pierce' },  // 斩击·长枪组：贯穿/突刺/回马枪
    { slot: 'weapon', name: '巨剑',     tag: '重击', stat: 'atk', v: 12, icon: '⚔', img: 'w03', fx: 'heavy' },  // 旋风·战斧组：震地/重劈/旋风斩
    { slot: 'weapon', name: '水晶法杖', tag: '奥术', stat: 'atk', v: 10, icon: '🔮', img: 'w23', fx: 'thrust' }, // 陨石·法杖组：火球/冰霜新星/奥术洪流
    { slot: 'weapon', name: '长弓',     tag: '贯穿', stat: 'atk', v: 8, icon: '🏹', img: 'w14', fx: 'pierce' },  // 剑雨·长弓组：贯穿箭/三连射/箭雨
    { slot: 'weapon', name: '燧发火枪', tag: '爆发', stat: 'atk', v: 11, icon: '🔫', img: 'w16', fx: 'pierce' }, // 飞刀·火枪组：散弹/爆头/穿甲弹
    { slot: 'weapon', name: '投掷飞刀', tag: '多重', stat: 'atk', v: 7, icon: '🔪', img: 'w17', fx: 'twin' },   // 雷电·飞刀组：刀扇/毒镖/飞刀风暴
    { slot: 'armor',  name: '皮甲', stat: 'hp',      v: 30, icon: '🧥' },
    { slot: 'armor',  name: '锁甲', stat: 'hp',      v: 42, icon: '🛡' },
    { slot: 'armor',  name: '法袍', stat: 'hp',      v: 26, icon: '👘' },
    { slot: 'armor',  name: '板甲', stat: 'hp',      v: 54, icon: '🛡' },
    { slot: 'ring',   name: '指环', stat: 'atk',     v: 7,  icon: '💍' },
    { slot: 'ring',   name: '护符', stat: 'hp',      v: 26, icon: '📿' },
    { slot: 'ring',   name: '宝石戒', stat: 'atk',   v: 6,  icon: '💎' },
    { slot: 'ring',   name: '骨戒', stat: 'atk',     v: 8,  icon: '🦴' },
    { slot: 'boots',  name: '轻靴', stat: 'speed',   v: 10, icon: '👟' },
    { slot: 'boots',  name: '重靴', stat: 'hp',      v: 28, icon: '🥾' },
    { slot: 'boots',  name: '疾行靴', stat: 'speed', v: 16, icon: '👢' },
    { slot: 'boots',  name: '铁靴', stat: 'hp',      v: 36, icon: '🥾' }
  ];
  const SLOTS = ['weapon', 'armor', 'ring', 'boots'];
  const SLOT_NAME = { weapon: '武器', armor: '护甲', ring: '饰品', boots: '鞋子' };

  /* 数值词条（保留少量，作为基础盘） */
  const AFFIXES = [
    { id: 'atk',    name: '攻击',   min: 2, max: 6,  int: true },
    { id: 'hp',     name: '生命',   min: 6, max: 16, int: true },
    { id: 'crit',   name: '暴击率', min: 1, max: 4,  pct: true },
    { id: 'critdmg',name: '暴伤',   min: 8, max: 24, pct: true },
    { id: 'aspeed', name: '攻速',   min: 3, max: 9,  pct: true },
    { id: 'speed',  name: '移速',   min: 2, max: 6,  int: true },
    { id: 'range',  name: '攻击范围', min: 3, max: 9, int: true },
    { id: 'lifesteal', name: '吸血', min: 1, max: 3, pct: true },
    { id: 'dr',     name: '减伤',   min: 2, max: 5,  pct: true },
    { id: 'xp',     name: '经验加成', min: 5, max: 15, pct: true },
    { id: 'thorns', name: '反伤',   min: 3, max: 8,  int: true }
  ];

  /* ---- 套装：集齐 2 件 / 4 件触发 ---- */
  const SETS = [
    { id: 'blood', name: '血族', color: '#e05a5a',
      pieces: { weapon: '血族之牙', armor: '血族胸甲', ring: '血族指环', boots: '血族战靴' },
      b2: '分裂 +1', b4: '3件：击杀回复 9% 生命，攻速 +55%' },
    { id: 'shadow', name: '暗影', color: '#8a7ad0',
      pieces: { weapon: '暗影匕首', armor: '暗影斗篷', ring: '暗影指环', boots: '暗影之靴' },
      b2: '穿透 +1', b4: '3件：暴击伤害 +130%，暴击溅射' },
    { id: 'stone', name: '磐石', color: '#8a9aa8',
      pieces: { weapon: '磐石之锤', armor: '磐石重甲', ring: '磐石指环', boots: '磐石战靴' },
      b2: '爆炸范围 +25%', b4: '3件：减伤 +38%，受伤反弹 70%' },
    { id: 'storm', name: '风暴', color: '#5cc8e0',
      pieces: { weapon: '风暴之矛', armor: '风暴战衣', ring: '风暴指环', boots: '风暴之靴' },
      b2: '弹射 +1', b4: '3件：攻击范围 +65%，命中额外弹射' }
  ];

  /* ---- 传说独特特效（暗金风格）---- */
  const UNIQUES = [
    { id: 'bloodthirst', name: '嗜血', desc: '击杀回复 3% 最大生命' },
    { id: 'thunder',     name: '雷鸣', desc: '暴击时对周围放电（50% 伤害）' },
    { id: 'vampire',     name: '血契', desc: '伤害的 4% 转为生命，溢出部分转为护盾' },
    { id: 'berserk',     name: '狂怒', desc: '生命越低伤害越高（最多 +60%）' },
    { id: 'executioner', name: '处决', desc: '对生命低于 30% 的敌人伤害翻倍' },
    { id: 'swift',       name: '迅捷', desc: '每次击杀立即重置攻击冷却' },
    { id: 'guardian',    name: '守护', desc: '每层免疫一次致命伤害' },
    { id: 'greed',       name: '贪婪', desc: '每次击杀永久 +0.4% 攻击（本局累积）' },
    { id: 'echo',        name: '回响', desc: '攻击有 18% 概率立即追加一击' },
    { id: 'frost',       name: '霜缚', desc: '命中使敌人减速 40%，持续 1.2 秒' },
    { id: 'thunderstep', name: '雷霆步', desc: '移动时留下电弧，对沿途敌人造成 35% 攻击伤害' },
    { id: 'meteorlord',  name: '陨星',   desc: '每 5 秒天降陨石（130 范围，200% 伤害）' },
    { id: 'dragonbreath',name: '龙息',   desc: '攻击有 22% 概率喷出扇形火焰（150% 伤害并点燃）' },
    { id: 'mirror',      name: '镜像',   desc: '攻击有 25% 概率召唤分身同步挥砍（70% 伤害）' },
    { id: 'corpseblast', name: '尸爆',   desc: '敌人死亡时爆炸，对 95 范围造成其 35% 最大生命伤害（可连锁）' },
    { id: 'thornmail',   name: '荆棘甲', desc: '受击时对 110 范围内敌人反弹 80% 伤害' },
    { id: 'timestop',    name: '时停',   desc: '每 14 秒冻结全场敌人 1.5 秒' },
    { id: 'soulharvest', name: '灵魂收割', desc: '击杀永久 +6% 攻击（最多 8 层），受伤损失一半' },
    { id: 'rift',        name: '裂空',   desc: '每 9 秒在最密集处撕开裂隙 3 秒，持续吸引并伤害' },
    { id: 'sacrifice',   name: '献祭',   desc: '攻击消耗 4% 最大生命换取 +60% 伤害' },
    { id: 'hunter',      name: '猎杀',   desc: '标记目标受到 +50% 伤害，击杀后转移并永久 +2% 攻击' },
    { id: 'wraith',      name: '幽影',   desc: '25% 概率闪避攻击，闪避后短暂加速' },
    { id: 'backstep',    name: '后跃',   desc: '受击时 40% 概率向后方跃开，脱离包围（2.5 秒冷却）' },
    { id: 'resonance',   name: '共鸣',   desc: '每次释放技能 +10% 攻击（最多 5 层），3 秒不释放清零' }
  ];

  const EKINDS = [
    { id: 'swarm',  name: '虫群', hp: 6,  atk: 24, speed: 59, r: 7,  color: '#d4703a', xp: 1 },
    { id: 'zombie', name: '腐尸', hp: 30, atk: 50, speed: 39, r: 13, color: '#6a7a4a', xp: 2 },
    { id: 'bat',    name: '蝠魔', hp: 20, atk: 36, speed: 53, r: 10, color: '#7a4a6a', xp: 2 },
    { id: 'golem',  name: '石魔', hp: 70, atk: 87, speed: 30, r: 17, color: '#6a5a4a', xp: 4 },
    { id: 'ghost',  name: '幽魂', hp: 40, atk: 74, speed: 48, r: 12, color: '#4a6a7a', xp: 3 },
    // ---- 行为怪：不再是「走过来打你」----
    { id: 'bomber', name: '自爆虫', hp: 9, atk: 18, speed: 64, r: 9,  color: '#e0602a', xp: 2, ai: 'explode', blast: 66 },
    { id: 'archer', name: '暗箭手', hp: 20, atk: 4, speed: 36, r: 11, color: '#8a6ad0', xp: 3, ai: 'shoot', shootR: 130, keep: 92 },
    { id: 'slime',  name: '裂体',   hp: 38, atk: 22, speed: 34, r: 14, color: '#4aa06a', xp: 3, ai: 'split' }
  ];


  /* ---- 武器基础技能：每把武器 3 个，各自独立冷却 ----
     攻击时从"冷却已就绪"的技能里按权重 w 随机挑一个释放（不是每次都放）。
     短剑=位移/灵动，战斧=范围/重击，匕首=爆发/毒，长枪=直线/冲锋。
     新增武器加一个数组；新技能类型在 applyWeaponSkill 里加一个 case。 */
  const WEAPON_SKILL = {
    '短剑': [
      { id: 'dash',   name: '突进',   tier: '小', cd: 3.0,  w: 3, dist: 18, rmul: 2.2, desc: '短CD位移：向前突进穿过沿途敌人（0 次挥砍，只用来够位/脱身）' },
      { id: 'flurry', name: '连斩',   tier: '中', cd: 6.0,  w: 2, mult: 2.4, rmul: 0.9, desc: '中CD爆发：挥 3 下（撩 → 扫 → 直刺），每刀 80%，共 240%' },
      { id: 'storm',  name: '剑舞',   tier: '大', cd: 9.0, w: 2, mult: 0.6, hits: 4, radius: 48, rmul: 1.0, self: 1, desc: '大招：旋身挥 4 下，每刀 60%，每刀都打身周一圈' }
    ],
    '战斧': [
      { id: 'quake',     name: '震地',   tier: '小', cd: 3.0,  w: 3, radius: 34, mult: 0.5, knock: 9, rmul: 0.9, desc: '短CD：砸地，半径内 50% 伤害并击退' },
      { id: 'cleave',    name: '重劈',   tier: '中', cd: 6.0,  w: 2, mult: 2.6, rmul: 0.85, desc: '中CD：单体重劈，260% 伤害' },
      { id: 'whirlwind', name: '旋风斩', tier: '大', cd: 9.0, w: 2, mult: 1.5, knock: 16, rmul: 1.0, self: 1, desc: '大招：原地旋转清场，范围 150% 并强击退' }
    ],
    '匕首': [
      { id: 'backstab', name: '背刺', tier: '小', cd: 2.6,  w: 3, mult: 1.0, rmul: 0.85, desc: '短CD：贴身快刺 100%，收招极快' },
      { id: 'poison',   name: '毒刃', tier: '中', cd: 6.0,  w: 2, mult: 0.5, dur: 5, rmul: 0.85, desc: '中CD：命中后中毒 5 秒持续掉血' },
      { id: 'storm',    name: '千刃', tier: '大', cd: 9.0, w: 2, mult: 0.55, hits: 4, radius: 50, rmul: 1.0, self: 1, desc: '大招：环身千刃连斩 4 次，每次 55%' }
    ],
    '长枪': [
      { id: 'pierce', name: '贯穿',   tier: '小', cd: 3.0,  w: 3, len: 115, width: 70, mult: 0.75, rmul: 1.15, desc: '短CD：向前贯穿整条直线' },
      { id: 'charge', name: '突刺',   tier: '中', cd: 7.0,  w: 2, dist: 22, width: 80, mult: 1.7, rmul: 2.0, desc: '中CD冲锋：向前冲锋，沿途 170% 伤害' },
      { id: 'sweep2', name: '回马枪', tier: '大', cd: 9.0, w: 2, len: 110, width: 75, mult: 1.3, rmul: 1.0, desc: '大招：前后各一道横扫，130% 伤害' }
    ],
    // ---- 远程/法术武器专属技能组 ----
    '长弓': [
      { id: 'pierceArrow', name: '贯穿箭', tier: '小', cd: 3.0,  w: 3, len: 135, width: 20, mult: 0.8, rmul: 1.2, desc: '短CD：超远贯穿箭，命中整条直线' },
      { id: 'tripleShot',  name: '三连射', tier: '中', cd: 6.0,  w: 2, mult: 0.7, rmul: 0.95, desc: '中CD：一次射出 3 支扇形箭，每支 70%' },
      { id: 'arrowRain',   name: '箭雨',   tier: '大', cd: 9.0, w: 2, radius: 48, hits: 5, mult: 0.6, rmul: 0.75, desc: '大招：目标区域降下 5 波箭雨，每波 60%' }
    ],
    '火枪': [
      { id: 'scatter',  name: '散弹',   tier: '小', cd: 3.2,  w: 3, mult: 0.42, rmul: 0.7, desc: '短CD：近距离扇形散弹，多发命中' },
      { id: 'headshot', name: '爆头',   tier: '中', cd: 6.5,  w: 2, mult: 2.6, rmul: 1.25, desc: '中CD爆发：单发爆头 260% + 强击退' },
      { id: 'apRound',  name: '穿甲弹', tier: '大', cd: 9.0, w: 2, len: 145, width: 17, mult: 2.0, rmul: 1.15, desc: '大招：穿甲弹贯穿整条直线，200% 伤害' }
    ],
    '法杖': [
      { id: 'fireball',   name: '火球',     tier: '小', cd: 3.2,  w: 3, radius: 32, mult: 0.75, rmul: 0.85, desc: '短CD：中距离火球炸开，半径内 75%' },
      { id: 'frostNova',  name: '冰霜新星', tier: '中', cd: 6.5,  w: 2, radius: 56, mult: 0.6, slow: 2.0, rmul: 0.7, self: 1, desc: '中CD控制：身周冰霜新星，减速 2 秒' },
      { id: 'arcaneBeam', name: '奥术洪流', tier: '大', cd: 9.0, w: 2, len: 130, width: 22, mult: 2.2, rmul: 1.2, desc: '大招：远距离奥术光束贯穿，220% 伤害' }
    ],
    '飞刀': [
      { id: 'fanBlades',  name: '刀扇',     tier: '小', cd: 3.0,  w: 3, mult: 0.38, n: 5, rmul: 0.95, desc: '短CD：扇形甩出 5 把飞刀，每把 38%' },
      { id: 'poisonDart', name: '毒镖',     tier: '中', cd: 6.0,  w: 2, mult: 0.7, dur: 5, rmul: 1.15, desc: '中CD：远距离毒镖，命中后中毒 5 秒' },
      { id: 'bladeStorm', name: '飞刀风暴', tier: '大', cd: 9.0, w: 2, radius: 60, hits: 5, mult: 0.45, rmul: 0.7, self: 1, desc: '大招：身周飞刀风暴，环身连斩 5 次，每次 45%' }
    ]
  };
  // 武器按种类/fx 复用八套基础技能组（staff/bow/gun/throw 走种类，其余走 fx）
  const FX_SKILL = { thrust: '短剑', heavy: '战斧', twin: '匕首', pierce: '长枪' };
  const KIND_SKILL = { staff: '法杖', bow: '长弓', gun: '火枪', throw: '飞刀' };
  for (const b of BASES) {
    if (b.slot !== 'weapon' || !b.fx) continue;
    if (WEAPON_SKILL[b.name]) continue;
    const byKind = KIND_SKILL[WEAPON_KIND[b.img]];
    WEAPON_SKILL[b.name] = WEAPON_SKILL[byKind] || WEAPON_SKILL[FX_SKILL[b.fx]];
  }
  const WEAPON_DEFAULT = '短剑';
  function weaponSkills(g) {
    const w = g.gear && g.gear.weapon;
    const key = (w && (w.base || w.name)) || WEAPON_DEFAULT;
    return WEAPON_SKILL[key] || WEAPON_SKILL[FX_SKILL[w && w.fx]] || WEAPON_SKILL[WEAPON_DEFAULT];
  }

  const TUNE = {
    killsPerStage: 20,
    killsGrow: 0.03,    // 每层所需击杀数的增长（原 0.05：30 层要杀 49 只，配合血量曲线必然超时）
    stageLimit: 100,
    maxDepth: 30,
    enemyHpGrow: 0.100,
    enemyAtkGrow: 0.074,
    enemyCapBase: 80,
    enemyCapPerDepth: 10,
    spawnBase: 0.34,
    spawnPerDepth: 0.022,
    /* 刷怪节奏 / 同屏上限：原公式在 d<=3 与 d>=4 之间是两套硬分支，
       间隔从 1.19s 直接跳到 0.22s（同屏 23 只 → 51 只），并且同屏上限
       随层数涨到 132 只——实测阵亡时中位同屏 114 只，死前 1.5 秒挨 7.2 下。
       猝死来自"被几十只同时围住"，不是单下伤害太高。 */
    spawnGap0: 1.05,     // 第 1 层的刷怪间隔
    spawnGapSlope: 0.020,// 每层缩短量（连续，不再分段）
    spawnGapMin: 0.46,   // 间隔下限（原 0.22）
    capBase0: 19,        // 同屏上限基数（原 20 / 42 两段）
    capGrow: 1.5,        // 每层允许的同屏增量（原 +3，30 层达 132）
    wave0: 3,            // 每波基础只数（原 4 层起直接 5+）
    waveSlope: 0.10,     // 每层增量
    waveMax: 7,          // 每波上限
    dropChance: 0,          // 肉鸽模式：不再随机掉落，每层三选一
    choiceCount: 3,
    skipGold: 22,
    healPerStage: 0.05,
    fuseCost: 25,
    rerollCost: 18,
    gambleCost: 30,
    xpNeedGrow: 1.95,
    /* 战斗基础 */
    baseAtk: 34,
    baseHp: 100,
    baseCrit: 5,
    baseCritdmg: 150,
    baseSpeed: 124,
    baseRange: 78,
    atkInterval: 0.62,
    /* 羁绊：同机制 3 件 → 效果倍率 */
    bondMult: 1.6,
    dropBias: 0.42,
    dropLife: 22,
    goldPerKill: 1,
    goldVar: 1,
    maxDrops: 40,
    /* 资源 */
    comboMax: 5,
    shieldPerHit: 8,
    shieldMax: 40,
    /* 难度曲线：档位墙 + 单次爆发封顶 */
    wallPow: 3,        // 越墙后血量增长指数（原 8）
    wallCap: 24,         // 越墙后血量硬上限（原无上限，30 层达 1e8）
    wallAtkPow: 0.2,     // 墙上对攻击的放大指数（原 0.3）
    hitCapPct: 0.45,     // 单次伤害最多占生命上限的比例（原无上限）
    atkLate: 1.9,         // 后期攻击陡增系数（原 0.6，配合封顶后需要更陡的基础攻击）
    lateGrow: 0.0075,     // 后期血/攻共用的陡增斜率（原 0.0105：30 层血量 ×600，而玩家 DPS 只涨 ×62，
                          // 实测 29 层单怪击杀耗时 2.2 秒 → 整层需 107 秒 > 100 秒上限，只能超时判负）
    /* 压力来源：玩家速度 124 远快于怪 30-64，近身怪整局只能蹭到十几下，
       所以真正的难度杠杆是"命中频率"，而不是单下伤害 */
    pressFrom: 6,        // 压力从第 6 层起才叠加（前几层保持原来的新手体验）
    speedGrow: 0.02,     // 每层怪物提速（原为固定速度）
    speedGrowCap: 0.55,  // 提速上限
    behCap: 0.45,        // 行为怪（自爆/暗箭/裂体）占比上限（原 0.14）
    behGrow: 0.02,       // 行为怪占比每层增长（原 0.010）
    shootCdMin: 2.4,     // 暗箭手射击间隔下限（原固定 5.0）
    shootCdGrow: 0.09,   // 每层缩短的射击间隔
    lsHitCap: 0.03,      // 单次吸血最多回生命上限的比例（原无上限）
    healRateCap: 0.017,  // 每秒治疗总量上限（占生命上限比例，原无上限）
    /* 续航重做（12-11）：原来 1.7%/秒 对所有续航一视同仁，
       三件再生"本该回 26/秒"实收 2.7/秒，89% 当场作废——堆件数零收益；
       而护盾走的是另一条路（受击即回 18% 上限），完全没有每秒上限，
       5 层三件就能做到"回盾 ≥ 承伤"直接无敌。一个独大、四个白给，这就是不平衡的来源。
       下面三个旋钮把两头都收回来：上限可随续航投入抬升，护盾也纳入同源预算。 */
    healRateStack: 0.25, // 每多 1 级续航（mechLv 求和），秒疗上限 +25%
    shieldRateCap: 0.05, // 护盾每秒获取上限（占生命上限比例），与秒疗同样随件数增长
    guardBankNeed: 0.25, // 铁壁：累计挡掉最大生命 25% 的伤害
    guardBankHeal: 0.08  // → 兑现为 8% 最大生命的治疗（仍吃秒疗封顶）
  };

  /* ============================================================
     开局特性：三选一，整局生效
     fx 字段直接接入 recalc / spawnAt / rollChoiceRarity / gainXp
     ============================================================ */
  const PERKS = [
    { id: 'berserk', name: '狂怒', icon: '🔥', color: '#ff7a5c',
      desc: '攻击 +30%，暴击率 +10%', cost: '最大生命 -30%',
      fx: { atkMul: 1.30, critAdd: 10, hpMul: 0.70 } },
    { id: 'bulwark', name: '铁壁', icon: '🛡', color: '#6aa8ff',
      desc: '减伤 +15%，护盾上限 +70%', cost: '攻击 -18%',
      fx: { drAdd: 15, shieldMul: 1.7, atkMul: 0.82 } },
    { id: 'swift', name: '疾风', icon: '💨', color: '#6ee8c0',
      desc: '移速 +25%，攻速 +20%', cost: '射程 -20%',
      fx: { speedMul: 1.25, aspeedAdd: 20, rangeMul: 0.80 } },
    { id: 'scholar', name: '学者', icon: '📖', color: '#c9a0ff',
      desc: '经验 +70%，升级更快', cost: '最大生命 -15%',
      fx: { xpMul: 1.7, hpMul: 0.85 } },
    { id: 'gambler', name: '赌徒', icon: '🎲', color: '#ffc85c',
      desc: '装备品质大幅提升（传奇概率 ×3）', cost: '敌人生命 +18%',
      fx: { rarityBoost: 1, enemyHpMul: 1.18 } },
    { id: 'plunder', name: '掠夺', icon: '💎', color: '#ff9ad0',
      desc: '每层三选一变成四选一', cost: '敌人生命 +25%',
      fx: { choiceBonus: 1, enemyHpMul: 1.25 } }
  ];
  const PERK_BY_ID = {};
  for (const _pk of PERKS) PERK_BY_ID[_pk.id] = _pk;

  /* ============================================================
     机制执行器（解释器模式）
     ctx = { g, target, dmg, power, crit }
     ============================================================ */
  /* 生成闪电折线点（起点/终点 + 中间抖动） */
  function makeBolt(a, b, segs, amp, rng){
    const rnd = rng || Math.random;
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const pts = [];
    for (let i = 0; i <= segs; i++){
      const t = i / segs;
      const j = (i === 0 || i === segs) ? 0 : (rnd() - 0.5) * amp;
      pts.push({ x: a.x + dx * t + nx * j, y: a.y + dy * t + ny * j });
    }
    return pts;
  }

  const EXEC = {
    split(g, ctx) {
      if (!ctx.target || ctx.target.hp <= 0) return;
      // 分裂范围：以主目标为中心，不是全屏。半径随等级/强化略微扩大
      const spR = 96 + (ctx.bonus || 0) * 18 + (g.awake === 'split' ? 30 : 0);
      const others = g.enemies.filter(e => e && e.hp > 0 && e !== ctx.target && inViewOf(g, e)
          && dist(e, ctx.target) <= spR)
        .sort((a, b) => dist(a, ctx.target) - dist(b, ctx.target));
      const n = (g.awake === 'split' ? 4 : 2) + (ctx.bonus || 0) + (g.up.master === 'bomber' ? 3 : 0);
      const mutSplit = g.mut && g.mut.has('split') && !ctx.mutLv;
      for (let i = 0; i < n && i < others.length; i++) {
        dealDamage(g, others[i], ctx.dmg * 0.60 * ctx.power);
        // 弹片视觉：一片碎刃从主目标飞向分裂目标，到达时才炸开命中环
        pushFx(g, { t: 'shard', x: ctx.target.x, y: ctx.target.y, x2: others[i].x, y2: others[i].y,
                    color: '#ffd08a', life: 0.17, max: 0.17, hitR: (others[i].r || 10) * 1.5 });
        // 质变·万箭：弹片再分裂一次
        if (mutSplit && others[i] && others[i].hp > 0) {
          EXEC.split(g, { target: others[i], dmg: ctx.dmg * 0.55, power: ctx.power * 0.8, bonus: 0, mutLv: 1 });
        }
        // 连锁爆破
        if (g.syn.has('splitBlast') && others[i] && others[i].hp > 0) {
          EXEC.explode(g, { target: others[i], dmg: ctx.dmg * 0.5, power: ctx.power * 0.6, bonus: 0 });
        }
      }
    },
    chain(g, ctx) {
      if (!ctx.target || ctx.target.hp <= 0) return;
      const mutChain = g.mut && g.mut.has('chain');
      const jumps = 3 + (ctx.bonus || 0) + (g.up.master === 'ranger' ? 3 : 0) + (mutChain ? 4 : 0);
      const awake = g.awake === 'chain';
      let cur = ctx.target, dmg = ctx.dmg * (mutChain ? 1 : 0.86);
      const hit = new Set([cur]);
      for (let i = 0; i < jumps; i++) {
        let next = null, nd = 1e9;
        for (const e of g.enemies) {
          if (e.hp <= 0 || hit.has(e)) continue;
          const d = dist(e, cur);
          if (d < nd) { nd = d; next = e; }
        }
        if (!next || nd > 260 || !inViewOf(g, next, 40)) break;
        hit.add(next);
        dealDamage(g, next, dmg * ctx.power);
        pushFx(g, { t: 'arc', x: cur.x, y: cur.y, x2: next.x, y2: next.y, color: '#8fd0ff',
                    life: 0.26, max: 0.26, makeSegs: () => makeBolt(cur, next, 5, Math.min(26, nd * 0.18), g.fxRng), hitR: (next.r || 10) * 1.2 });
        // 雷动：每次弹射命中都累积连击
        if (g.syn.has('chainCombo') && g.res.comboMax > 0) EXEC.combo(g, { power: ctx.power, dmg: ctx.dmg, bonus: 0 });
        // 雷链：引爆落点附近地雷
        if (g.syn.has('mineChain')) {
          for (let mi = g.mines.length - 1; mi >= 0; mi--) {
            const m = g.mines[mi];
            if (dist(m, next) <= 55) {
              for (const e2 of g.enemies.slice()) if (e2 && e2.hp > 0 && dist(e2, m) <= 60) dealDamage(g, e2, m.dmg);
              pushFx(g, { t: 'ring', x: m.x, y: m.y, color: '#ff8040', life: 0.3, max: 0.3, r: 60 });
              g.mines.splice(mi, 1);
            }
          }
        }
        if (!awake && g.up.master !== 'ranger') dmg *= 0.82;
        cur = next;
      }
    },
    pierce(g, ctx) {
      if (!ctx.target || ctx.target.hp <= 0) return;
      const p = g.player;
      const ang = Math.atan2(ctx.target.y - p.y, ctx.target.x - p.x);
      const maxPierce = g.awake === 'pierce' ? 6 : 3;   // 限制贯穿目标数，避免密集层无限放大
      let pierced = 0, far = null, farD = -1;
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0 || e === ctx.target) continue;
        if (pierced >= maxPierce) break;
        const a2 = Math.atan2(e.y - p.y, e.x - p.x);
        let da = Math.abs(a2 - ang); if (da > Math.PI) da = 2 * Math.PI - da;
        if (da < 0.42 && dist(e, p) <= p.range + 20) {
          pierced++;
          dealDamage(g, e, ctx.dmg * (g.awake === 'pierce' ? 1.0 : 0.86) * (g.up.master === 'ranger' ? 1.5 : 1) * ctx.power);
          pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#8ab4ff', life: 0.16, max: 0.16, r: (e.r || 10) * 1.25 });
          const dd = dist(e, p);
          if (dd > farD) { farD = dd; far = e; }
          if (g.syn.has('pierceMine')) g.mines.push({ x: e.x, y: e.y, dmg: ctx.dmg * 0.8 * ctx.power, life: 5, armed: 0.3 });
          // 裂空：穿透命中的敌人也会分裂
          if (g.syn.has('pierceSplit') && e.hp > 0) EXEC.split(g, { target: e, dmg: ctx.dmg * 0.5, power: ctx.power * 0.6, bonus: 0 });
        }
      }
      // 贯穿光束：从玩家射到最远命中点，让"一枪穿一排"看得见
      if (far) pushFx(g, { t: 'line', x: p.x, y: p.y, x2: far.x, y2: far.y, color: '#8ab4ff', life: 0.16, max: 0.16 });
    },
    lifesteal(g, ctx) {
      const rate = 0.045 + (ctx.bonus || 0) + (g.up.master === 'berserker' ? 0.12 : 0);
      const p = g.player;
      /* 单次吸血封顶：后期攻速 + 群体伤害下，吸血原本一口就能回满，
         这是"回复 > 承伤"的主要来源 */
      const h = Math.min(Math.max(1, Math.round(ctx.dmg * rate * ctx.power)), Math.max(1, Math.round(p.maxHp * TUNE.lsHitCap)));
      const over = healPlayer(g, h, '机制·吸血').over;
      // 血盾：溢出转护盾
      if (over > 0 && g.syn.has('bloodShield') && g.res.shieldMax > 0) {
        const b2 = g.res.shield;
        g.res.shield = Math.min(g.res.shieldMax, g.res.shield + over);
        recSurv(g, 'shield', '协同·血盾', g.res.shield - b2);
      }
      // 觉醒：伤害 15% 额外转护盾
      if (g.awake === 'lifesteal' && g.res.shieldMax > 0) {
        const b3 = g.res.shield;
        g.res.shield = Math.min(g.res.shieldMax, g.res.shield + Math.round(ctx.dmg * 0.15 * ctx.power));
        recSurv(g, 'shield', '觉醒·吸血', g.res.shield - b3);
      }
    },
    explode(g, ctx) {
      if (!ctx.target || ctx.target.hp <= 0) return;
      const mutExp = g.mut && g.mut.has('explode');
      const R = 74 * (1 + (ctx.bonus || 0)) * (g.awake === 'explode' ? 1.5 : 1) * (g.up.master === 'bomber' ? 1.6 : 1) * (mutExp ? 1.8 : 1);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0 || e === ctx.target) continue;
        if (dist(e, ctx.target) <= R) dealDamage(g, e, ctx.dmg * (mutExp ? 0.7 : 0.5) * ctx.power);
      }
      pushFx(g, { t: 'ring', x: ctx.target.x, y: ctx.target.y, color: '#ffa040', life: 0.3, max: 0.3, r: R });
    },
    shield(g, ctx) {
      const r = g.res;
      // 由 recalc 的基准乘本件加成，绝对赋值（不累乘），这样等级成长不会被抹掉
      const base = r.shieldMaxBase || TUNE.shieldMax;
      r.shieldMax = Math.round(base * (1 + (ctx.bonus || 0)) * (g.awake === 'shield' ? 2 : 1) * (g.up.master === 'guardian' ? 1.8 : 1));
      const b0 = r.shield;
      // 每秒护盾上限：挨打越勤回盾越快的正反馈保留，但总量受控，且随续航投入放宽
      let gain = r.shieldMax * 0.18 * ctx.power;
      {
        const cs = g.player.maxHp * (TUNE.shieldRateCap || 0) * (1 + (TUNE.healRateStack || 0) * (sustainLv(g) - 1));
        if (cs > 0) {
          const sec = Math.floor(g.time);
          if (g._shSec !== sec) { g._shSec = sec; g._shAcc = 0; }
          const left = cs - g._shAcc;
          if (left <= 0) { recSurv(g, 'healCut', '护盾·超限', gain); gain = 0; }
          else if (gain > left) { recSurv(g, 'healCut', '护盾·超限', gain - left); gain = left; }
          g._shAcc += gain;
        }
      }
      r.shield = Math.min(r.shieldMax, r.shield + gain);
      recSurv(g, 'shield', '机制·护盾', r.shield - b0);
    },
    combo(g, ctx) {
      const r = g.res;
      r.combo = Math.min(r.comboMax, r.combo + 1);
      if (r.combo >= r.comboMax) {
        // 释放连斩
        const dmg = g.player.atk * r.combo * 1.2 * ctx.power * (g.awake === 'combo' ? 2 : 1) * (g.up.master === 'berserker' ? 2.0 : 1);
        for (const e of g.enemies.slice()) {
          if (e && e.hp > 0 && dist(e, g.player) <= g.player.range + 40) dealDamage(g, e, dmg * 0.5);
        }
        pushFx(g, { t: 'ring', x: g.player.x, y: g.player.y, color: '#ffd75c', life: 0.35, max: 0.35, r: 90 });
        r.combo = 0;
      }
    },
    mine(g, ctx) {
      if (!ctx.target || ctx.target.hp <= 0) return;
      if (g.rng() > Math.min(0.85, 0.3 + (g.mods.mine || 0) * 0.18) * ctx.power) return;
      g.mines.push({ x: ctx.target.x, y: ctx.target.y, dmg: ctx.dmg * 1.2 * ctx.power, life: 6 + (g.mods.duration || 0), armed: 0.35 });
    },
    summon(g, ctx) {
      const awake = g.awake === 'summon';
      const capS = (awake ? 8 : 4) + (g.up.master === 'summoner' ? 3 : 0) + (g.mods.summon || 0) * 2;
      if (g.summons.length >= capS) return;
      const dur = awake ? 9999 : 8 * (1 + (ctx.bonus || 0) * 0.5 + (g.mods.duration || 0) * 0.15);
      // 生成在主角周围一圈（34~48），避免直接叠在主角身上
      const _ang = g.rng() * 6.2832, _dd = 34 + g.rng() * 14;
      g.summons.push({
        x: g.player.x + Math.cos(_ang) * _dd, y: g.player.y + Math.sin(_ang) * _dd,
        hp: 999, life: dur, maxLife: dur, cd: 0,
        dmg: (g.player.atk * 0.42) * ctx.power * (g.up.master === 'summoner' ? 1.8 : 1), r: 8
      });
    },
    whirl(g, ctx) {
      const R = g.player.range * 1.15 * (1 + (ctx.bonus || 0));
      let mult = g.awake === 'whirl' ? 1.6 : 1;
      const list = g.enemies.filter(e => e && e.hp > 0 && e !== ctx.target && dist(e, g.player) <= R);
      // 刃风：旋风命中 3 个以上时伤害 +50%
      if (g.syn.has('whirlPierce') && list.length >= 3) mult *= 1.5;
      let hits = 0;
      for (const e of list) { dealDamage(g, e, ctx.dmg * 0.8 * mult * ctx.power); hits++; }
      pushFx(g, { t: 'ring', x: g.player.x, y: g.player.y, color: '#cfe8ff', life: 0.25, max: 0.25, r: R });
      // 旋风斩：每命中 +1 连击
      if (g.syn.has('whirlCombo') && g.res.comboMax > 0) {
        for (let i = 0; i < hits; i++) EXEC.combo(g, { power: ctx.power, dmg: ctx.dmg, bonus: 0 });
      }
    }
  };

  /* ============================================================
     装备生成
     ============================================================ */
  function rollTier(rng, rarityIdx) {
    const boost = RARITY_TIER_BOOST[rarityIdx] || 0;
    const w = { 1: TIER_W[1] - boost * 100, 2: TIER_W[2], 3: TIER_W[3] + boost * 100 };
    const total = w[1] + w[2] + w[3];
    let r = rng() * total;
    if ((r -= w[1]) < 0) return 1;
    if ((r -= w[2]) < 0) return 2;
    return 3;
  }
  function pickMech(rng, tier) {
    const pool = Object.values(MECHANICS).filter(m => m.tier === tier);
    return pool[Math.floor(rng() * pool.length)].id;
  }
  function rollRarity(rng, depth) {
    const r = rng();
    // 深层更容易出高稀有：装备质量必须随深度成长，否则后期三选一毫无意义
    const boost = Math.min(0.10, Math.max(0, (depth || 1) - 1) * 0.004);
    if (r > 0.985 - boost * 1.4) return 3;
    if (r > 0.90 - boost * 1.2) return 2;
    if (r > 0.62 - boost) return 1;
    return 0;
  }
  /* 基础武器 → 攻击流派：远程/法术按种类，近战按动作。掉落与开局共用，避免两处漂移 */
  function weaponBuildOf(base) {
    const k = WEAPON_KIND[base.img];
    if (k === 'staff') return 'meteor';
    if (k === 'bow') return 'swordRain';
    if (k === 'gun') return 'dagger';
    if (k === 'throw') return 'lightning';
    if (base.fx === 'heavy') return 'whirl';
    return 'slash';
  }

  function makeItem(gOrRng, depth, forceSlot, forceRarity, biasMech, opts) {
    const g = (gOrRng && gOrRng.rng) ? gOrRng : null;
    const rng = g ? g.rng : gOrRng;
    let ri = forceRarity != null ? forceRarity : rollRarity(rng, depth);
    if (opts && (opts.forceMech || opts.forceSet) && ri < 1) ri = 1;
    const R = RARITY[ri];
    const pool = forceSlot ? BASES.filter(b => b.slot === forceSlot) : BASES;
    let base = pool[Math.floor(rng() * pool.length)];

    // 武器槽：攻击流派按武器种类固定（不再随机，避免近战武器随机成远程大射程）
    const weapon = base.slot === 'weapon' ? weaponBuildOf(base) : null;

    // 机制修饰符：数量 = 稀有度（普通1/魔法2/稀有3/传说4）
    const modCount = Math.min(5, [1, 2, 3, 4][ri] + ((depth || 1) >= 15 ? 1 : 0) - (ri >= 3 ? 2 : 0));   // 传说词条更少（用规则换底子）
    const mods = [];
    const avail = MOD_IDS.filter(k => !MODS[k].slots || MODS[k].slots.includes(base.slot));
    for (let i = 0; i < modCount && avail.length; i++) {
      let tw = 0;
      for (const k of avail) tw += MODS[k].w;
      let r = rng() * tw, pick = avail[0];
      for (const k of avail) { if ((r -= MODS[k].w) < 0) { pick = k; break; } }
      avail.splice(avail.indexOf(pick), 1);
      const M = MODS[pick];
      // 词条数值随深度成长：越深越强，让后期换装仍有明显提升（决策点持续有价值）
      const growRate = (M.grow != null ? M.grow : 0.075);
      const dScale = 1 + Math.max(0, (depth || 1) - 1) * growRate;
      const v = Math.max(1, Math.round((M.min + Math.floor(rng() * (M.max - M.min + 1))) * dScale));
      mods.push({ k: pick, v });
    }

    // 触发特效（稀有属性）
    let mech = null;
    const dTier = (depth || 1) >= 18 ? 3 : (depth || 1) >= 8 ? 2 : 1;   // 机制随深度解锁
    if (rng() < (R.mechChance || 0)) mech = pickMech(rng, dTier);
    if (biasMech && ri >= 1 && ((opts && opts.forceMech) || rng() < TUNE.dropBias)) mech = biasMech;
    if (opts && opts.randomMech && ri >= 1 && !mech) mech = pickMech(rng, dTier);

    // 武器专属辅助：稀有以上 35%，优先匹配当前武器
    let wmod = null;
    if (ri >= 1 && rng() < 0.35) {
      const curW = g && g.gear && g.gear.weapon && g.gear.weapon.weapon;
      let cands;
      if (curW && WM_BY_WEAPON[curW] && rng() < 0.75) cands = WM_BY_WEAPON[curW];
      else cands = Object.keys(WEAPON_MODS);
      if (cands && cands.length) wmod = cands[Math.floor(rng() * cands.length)];
    }

    // 触发条件
    const trigKeys = Object.keys(TRIGGERS);
    const tw2 = trigKeys.reduce((a, k) => a + TRIGGERS[k].w, 0);
    let tr = rng() * tw2, trigger = 'onHit';
    for (const k of trigKeys) { if ((tr -= TRIGGERS[k].w) < 0) { trigger = k; break; } }

    // 传说独特：不附带机制（用机制槽换规则），避免「无脑堆传说」通吃
    let unique = null;
    if (ri >= 3) {
      unique = UNIQUES[Math.floor(rng() * UNIQUES.length)];
      mech = null;
    }

    // 套装：凑齐后额外给 1 个机制修饰
    let setId = null, setName = null;
    const wantSet = (opts && opts.forceSet) || (ri >= 1 && rng() < 0.42);
    if (!unique && wantSet) {
      let bias = g ? biasSetPiece(g, rng, forceSlot || null) : null;
      if (bias && bias.slot) { setId = bias.setId; setName = bias.name; base = BASES.filter(b => b.slot === bias.slot)[0] || base; }
      else {
        const st = SETS[Math.floor(rng() * SETS.length)];
        if (st.pieces[base.slot]) { setId = st.id; setName = st.pieces[base.slot]; }
      }
    }

    // 层级制：装备不携带任何特效，特效只通过「机制升级」奖励成长
    mech = null;

    const fullName = unique ? `${unique.name}·${base.name}` : (setName || base.name);
    return {
      slot: base.slot, base: base.name, icon: base.icon, img: base.img || null, fx: base.fx || null, tag: base.tag || null, rarity: ri,
      name: fullName, rname: R.name, color: R.color,
      power: 1 + ri * 0.04,   // 装备无数值属性，机制强度随品质微增
      mech, trigger, weapon, wmod, mods,
      unique: unique ? unique.id : null, uname: unique ? unique.name : null,
      setId, setName
    };
  }

  /* ---- 淬炼（三选一里的强化选项）：不换装，永久提升一个维度，有上限 ---- */
  const UPG_TYPES = [
    { key: 'atk',       name: '锋锐', icon: '⚔', desc: '攻击 +9%',      max: 8, color: '#ff9a5c' },
    { key: 'hp',        name: '坚韧', icon: '❤', desc: '最大生命 +14%', max: 8, color: '#7ee0a0' },
    { key: 'crit',      name: '精准', icon: '✦', desc: '暴击率 +4%',    max: 6, color: '#ffd75c' },
    { key: 'aspeed',    name: '疾风', icon: '⚡', desc: '攻速 +7%',      max: 6, color: '#8ad0ff' },
    { key: 'mechBoost', name: '共鸣', icon: '◈', desc: '机制效果 +12%', max: 5, color: '#c78aff' }
  ];

  /* ---- 肉鸽三选一：每层通关后从 3 件候选里挑 1 件 ---- */
  function rollChoiceRarity(g) {
    const d = g.depth, r = g.rng();
    const boost = (g.perkFx && g.perkFx.rarityBoost) || 0;
    const leg = Math.min(0.55, (0.02 + d * 0.012) * (boost ? 3 : 1));
    const rare = Math.min(0.70, (0.20 + d * 0.018) * (boost ? 1.5 : 1));
    if (r < leg) return 3;
    if (r < leg + rare) return 2;
    if (r < leg + rare + 0.30) return 1;
    return 0;
  }
  function makeChoices(g, mode) {
    const n = TUNE.choiceCount + (g.choiceBonus || 0);
    g.choiceBonus = 0;
    // 槽位：固定包含"当前最弱/空槽"，其余随机（既补短板又保留滚雪球空间）
    const ranked = SLOTS.slice().sort((a, b) => itemScore(g.gear[a]) - itemScore(g.gear[b]));
    const rest = ranked.slice(1);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(g.rng() * (i + 1));
      const t = rest[i]; rest[i] = rest[j]; rest[j] = t;
    }
    const slots = [ranked[0]].concat(rest.slice(0, Math.max(1, n - 1)));
    const out = [];
    const bm = biasMechFor(g) || mainMech(g) || g._prefMech || null;
    // 生存机制计数：不足 2 件时，第一个选项强制给生存机制（否则玩家会被怪活活打死）
    const SURV = ['lifesteal', 'shield', 'regen', 'thorns', 'guard'];
    let survN = 0;
    for (const k0 of SURV) { if ((g.mechLv || {})[k0] > 0) survN++; }
    const needSurv = survN < 2;
    for (let i = 0; i < n; i++) {
      const slot = slots[i % slots.length];
      const ri = mode === 'start' ? 1 : rollChoiceRarity(g);
      let it;
      // 第三张是「成长位」：淬炼 / 重铸 / 路线 三选一
      if (i === 2 && mode !== 'start') {
        const roll3 = g.rng();
        const main = mainMech(g);
        const canReforge = !!main && SLOTS.some(s2 => g.gear[s2] && g.gear[s2].mech && g.gear[s2].mech !== main);
        if (roll3 < 0.18 && canReforge) {
          const cand = SLOTS.filter(s2 => g.gear[s2] && g.gear[s2].mech && g.gear[s2].mech !== main)
            .sort((a, b) => itemScore(g.gear[a], g) - itemScore(g.gear[b], g));
          const slotR = cand[0], tgt = g.gear[slotR];
          const M = MECHANICS[main], OM = MECHANICS[tgt.mech];
          out.push({ kind: 'reforge', name: '重铸', icon: '⟳', color: '#8ad0ff', slot: slotR,
                     fromMech: tgt.mech, toMech: main,
                     desc: `${SLOT_NAME[slotR]}：${OM ? OM.name : tgt.mech} → ${M ? M.name : main}` });
          continue;
        }
        // 机制升级：提升某个特效的层级（层级制，不挂装备）
        if (roll3 < 0.50) {
          const dTier2 = g.depth >= 18 ? 3 : g.depth >= 8 ? 2 : 1;
          const lv = g.mechLv || {};
          const upgradable = Object.keys(lv).filter(k => lv[k] < 5);
          const mm = mainMech(g);
          let key;
          if (upgradable.length && g.rng() < 0.62) {
            // 优先升当前主流，便于凑共鸣/觉醒
            key = (mm && lv[mm] && lv[mm] < 5) ? mm : upgradable[Math.floor(g.rng() * upgradable.length)];
          } else {
            const pool = Object.keys(MECHANICS).filter(k => (lv[k] || 0) < 5);
            key = pool[Math.floor(g.rng() * pool.length)];
          }
          const MM = MECHANICS[key];
          const cur = lv[key] || 0;
          out.push({ kind: 'mech', key, name: MM.name + ' +1', icon: MM.icon, color: '#c78aff',
                     desc: MM.desc || '', cost: MM.cost || null,
                     from: cur, to: cur + 1, isNew: cur === 0 });
          continue;
        }
        if (roll3 < 0.62) {
          const routes = [
            { route: 'elite', name: '精英之路', icon: '☠', color: '#ff8a5c', desc: '下一层敌人 +50%，击杀需求 −30%' },
            { route: 'vault', name: '宝库之路', icon: '◈', color: '#ffd75c', desc: '下一层击杀需求减半，多一个选项' },
            { route: 'rest',  name: '休整之路', icon: '⛨', color: '#7ee0a0', desc: '下一层只有 6 只怪，回满生命' }
          ];
          out.push({ kind: 'route', ...routes[Math.floor(g.rng() * routes.length)] });
          continue;
        }
        const avail = UPG_TYPES.filter(u => (g.up[u.key] || 0) < u.max);
        if (avail.length) {
          const u = avail[Math.floor(g.rng() * avail.length)];
          out.push({ kind: 'upg', key: u.key, name: u.name, icon: u.icon, desc: u.desc,
                     lvl: (g.up[u.key] || 0), max: u.max, color: u.color, slot: null });
          continue;
        }
      }
      if (i === 0) {
        // 生存位：缺生存机制时，直接给「生存机制升级」卡
        if (needSurv) {
          const lv0 = g.mechLv || {};
          const cands = SURV.filter(k => (lv0[k] || 0) < 5);
          const sm = cands.length ? cands[Math.floor(g.rng() * cands.length)] : SURV[Math.floor(g.rng() * SURV.length)];
          const MM2 = MECHANICS[sm];
          const cur0 = lv0[sm] || 0;
          out.push({ kind: 'mech', key: sm, name: MM2.name + ' +1', icon: MM2.icon, color: '#c78aff',
                     desc: MM2.desc || '', cost: MM2.cost || null, from: cur0, to: cur0 + 1, isNew: cur0 === 0 });
          continue;
        }
        it = makeItem(g, g.depth, slot, Math.max(1, ri), bm, { randomMech: true });
      } else if (i === 1) {
        // 套装向：必定凑一套（已有套装优先补缺部位）
        it = makeItem(g, g.depth, slot, Math.max(2, ri), null, { forceSet: true });
      } else {
        // 品质向：高方差——要么极品要么垃圾，考验选卡眼光
        const roll = g.rng();
        const qri = mode === 'start' ? 1 : (roll < 0.45 ? 3 : (roll < 0.75 ? 2 : 0));
        it = makeItem(g, g.depth, slot, qri, null);
      }
      out.push(it);
    }
    // 质变：每 5 层，把第一张卡换成「已有机制的进化」
    if (mode !== 'start' && g.depth % 5 === 0 && g.mut && out.length) {
      const owned = Object.keys(g.mechCounts || {})
        .filter(k => (g.mechCounts[k] || 0) > 0 && MUTATIONS[k] && !g.mut.has(k));
      if (owned.length) {
        const k = owned[Math.floor(g.rng() * owned.length)];
        const M = MUTATIONS[k];
        out[0] = { kind: 'mut', key: k, name: M.name, icon: M.icon, color: M.color,
                   desc: M.desc, mechName: (MECHANICS[k] || {}).name || k };
      }
    }
    return out;
  }
  function chooseItem(g, idx) {
    if (!g.choices) return false;
    const it = g.choices[idx];
    if (!it) return false;
    if (it.kind === 'mut') {
      if (!g.mut) g.mut = new Set();
      g.mut.add(it.key);
      g.choices = null; g.choosing = false; g.paused = false;
      recalc(g);
      addLog(g, `质变 · ${it.name}`);
      return true;
    }
    if (it.kind === 'mech') {
      if (!g.mechLv) g.mechLv = {};
      const cur = g.mechLv[it.key] || 0;
      if (cur >= 5) return false;
      g.mechLv[it.key] = cur + 1;
      g.choices = null; g.choosing = false; g.paused = false;
      recalc(g);
      addLog(g, `${(MECHANICS[it.key] || {}).name || it.key} 提升至 ${g.mechLv[it.key]} 级`);
      return true;
    }
    if (it.kind === 'reforge') {
      const tgt = g.gear[it.slot];
      if (!tgt) return false;
      tgt.mech = it.toMech;
      if (!tgt.trigger) tgt.trigger = 'onHit';
      if (!tgt.power) tgt.power = 1;
      g.choices = null; g.choosing = false; g.paused = false;
      recalc(g);
      addLog(g, `重铸 ${SLOT_NAME[it.slot]} → ${(MECHANICS[it.toMech] || {}).name || it.toMech}`);
      return true;
    }
    if (it.kind === 'route') {
      g.nextRoute = it.route;
      g.choices = null; g.choosing = false; g.paused = false;
      addLog(g, `选择路线：${it.name}`);
      return true;
    }
    if (it.kind === 'upg') {
      const cur = g.up[it.key] || 0;
      if (cur >= it.max) return false;
      g.up[it.key] = cur + 1;
      g.choices = null; g.choosing = false; g.paused = false;
      recalc(g);
      addLog(g, `淬炼 ${it.name} ${g.up[it.key]}/${it.max}（${it.desc}）`);
      return true;
    }
    const old = g.gear[it.slot];
    g.gear[it.slot] = it;
    g.choices = null; g.choosing = false; g.paused = false;
    recalc(g);
    addLog(g, old ? `装备 ${it.name}（换下 ${old.name}）` : `装备 ${it.name}`);
    return true;
  }
  function skipChoice(g) {
    if (!g.choices) return false;
    g.choices = null; g.choosing = false; g.paused = false;
    addLog(g, '跳过选择');
    return true;
  }
  // 选择开局特性 → 应用并进入首个装备三选一
  function choosePerk(g, id) {
    const pk = PERK_BY_ID[id];
    if (!pk) return;
    g.perk = id;
    g.perkFx = pk.fx;
    g.perkPending = false;
    g.perkChoices = null;
    g.choosing = false;
    g.paused = false;
    recalc(g);
    g.player.hp = g.player.maxHp;
    addLog(g, `特性 · ${pk.name}`);
    // 选完特性直接开打，不再额外给一次开局装备选择
    g.choices = null;
    g.choosing = false;
    g.paused = false;
  }

  // 奖励改为「累计」：先记账，不打断战斗，玩家自己点按钮领
  function openChoices(g, mode) {
    g.pendingChoices = (g.pendingChoices || 0) + 1;
    if (mode) g.pendMode = mode;
    addLog(g, `奖励 ×${g.pendingChoices} 待领取`);
  }

  // 玩家点按钮 → 真正展开一次三选一
  function openPending(g) {
    if (!g || g.choosing) return false;
    if (!(g.pendingChoices > 0)) return false;
    g.pendingChoices--;
    g.choiceSeq = (g.choiceSeq || 0) + 1;
    g.choices = makeChoices(g, g.pendMode);
    g.choosing = true;
    g.paused = true;
    return true;
  }

  // 收集装备的机制修饰符（不再有数值属性）
  function itemMods(it) {
    const o = {};
    if (!it) return o;
    for (const m of (it.mods || [])) o[m.k] = (o[m.k] || 0) + m.v;
    return o;
  }
  function itemTotals(it) { return itemMods(it); }

  function itemScore(it, g) {
    if (!it) return 0;
    const m = itemMods(it);
    let s = 0;
    // 每个机制修饰的等效价值（近似 DPS 增益）
    s += (m.projectiles || 0) * 26;
    s += (m.split || 0) * 22;
    s += (m.chain || 0) * 20;
    s += (m.pierce || 0) * 18;
    s += (m.range || 0) * 0.9;
    s += (m.aoe || 0) * 0.6;
    s += (m.rate || 0) * 1.1;
    s += (m.summon || 0) * 16;
    s += (m.mine || 0) * 14;
    s += (m.duration || 0) * 8;
    if (it.mech) {
      const mt = (MECHANICS[it.mech] || {}).tier || 1;
      s += 30 + mt * 12;
      const mc = (MECHANICS[it.mech] || {}).cost;
      if (mc) { let pen = 0; for (const k in mc) pen += Math.abs(mc[k]); s -= pen * 1.1; }
    }
    if (it.wmod) s += 18;
    if (it.unique) s += 40;
    if (it.setId) s += 8;
    // 与当前 build 的协同：同样机制能凑共鸣/觉醒，拆散已有共鸣要扣分
    if (g) {
      const mc = g.mechCounts || {};
      const same = (it.mech && mc[it.mech]) ? mc[it.mech] : 0;
      if (same > 0) s += 10 * same;
      if (it.setId && g.sets) { const st = g.sets.find(x => x.id === it.setId); if (st) s += 12 * st.n; }
      const cur = g.gear && g.gear[it.slot];
      if (cur && cur.mech && cur.mech !== it.mech) {
        const n = mc[cur.mech] || 0;
        if (n >= 2) s -= 9 * (n - 1);
      }
      // 跨流派冲突：新机制的对立流派已有多件时扣分
      if (it.mech) {
        const foes = MECH_CONFLICT[MECH_CLASS[it.mech]] || [];
        let fn2 = 0;
        for (const k in mc) if (mc[k] > 0 && foes.includes(MECH_CLASS[k])) fn2 += mc[k];
        if (fn2 > 0) s -= 14 * fn2;
      }
    }
    return s;
  }

  // 套装掉落偏向：优先给已有套装的缺失部位
  function biasSetPiece(g, rng, slot) {
    const cnt = {};
    for (const sl of SLOTS) { const it = g.gear[sl]; if (it && it.setId) cnt[it.setId] = (cnt[it.setId] || 0) + 1; }
    let target = null, mx = 0;
    for (const k in cnt) if (cnt[k] > mx) { target = k; mx = cnt[k]; }
    if (!target) return null;
    const st = SETS.find(x => x.id === target);
    if (!st) return null;
    const missing = SLOTS.filter(sl => (!slot || sl === slot) && !(g.gear[sl] && g.gear[sl].setId === target) && st.pieces[sl]);
    if (!missing.length) return null;
    return { setId: target, slot: missing[Math.floor(rng() * missing.length)], name: st.pieces[missing[Math.floor(rng() * missing.length)]] };
  }

  // 掉落偏向：优先补齐玩家已装备但件数最少的机制（利于 2+2 流派成型）
  function biasMechFor(g) {
    const c = g.mechLv || {};
    const owned = Object.keys(c).filter(k => c[k] >= 1);
    if (!owned.length) return null;
    // 优先凑 2 件共鸣：先补"只有 1 件"的机制，其次 2 件
    const one = owned.filter(k => c[k] === 1);
    if (one.length) return one[0];
    const two = owned.filter(k => c[k] === 2);
    if (two.length) return two[0];
    return null;
  }

  function mainMech(g) {
    const c = g.mechLv || {};
    let best = null, n = 0;
    for (const k in c) if (c[k] > n) { n = c[k]; best = k; }
    return best;
  }
  // 预览：把 item 临时装上，对比换装前后的属性 / 机制 / 协同，然后完整还原
  function previewEquip(g, item) {
    const slot = item.slot;
    const old = g.gear[slot];
    const hpSave = g.player.hp;
    const snap = () => ({
      atk: g.player.atk, hp: g.player.maxHp, crit: g.player.crit, cd: g.player.critdmg,
      ai: g.player.atkInterval, rg: g.player.range, sp: g.player.speed,
      mc: Object.assign({}, g.mechCounts || {}), syn: new Set(g.syn || [])
    });
    const b = snap();
    g.gear[slot] = item;
    recalc(g);
    const a = snap();
    g.gear[slot] = old;
    recalc(g);
    g.player.hp = Math.min(g.player.maxHp, hpSave);
    const mechGain = [], mechLoss = [];
    for (const k in a.mc) if ((a.mc[k] || 0) > (b.mc[k] || 0)) mechGain.push(k);
    for (const k in b.mc) if ((b.mc[k] || 0) > (a.mc[k] || 0)) mechLoss.push(k);
    const synGain = [...a.syn].filter(x => !b.syn.has(x));
    const synLoss = [...b.syn].filter(x => !a.syn.has(x));
    return { b, a, mechGain, mechLoss, synGain, synLoss };
  }

  function hasUnique(g, id) {
    for (const sl of SLOTS) { const it = g.gear[sl]; if (it && it.unique === id) return true; }
    return false;
  }

  function mechCounts(gear) {
    const c = {};
    for (const s of SLOTS) { const it = gear[s]; if (it && it.mech) c[it.mech] = (c[it.mech] || 0) + 1; }
    return c;
  }
  const BOND_TIERS = [
    { need: 2, mult: 1.55, atk: 0,    label: '共鸣' },
    { need: 3, mult: 2.20, atk: 0.30, label: '强共鸣' },
    { need: 4, mult: 2.50, atk: 0.45, label: '全共鸣' }
  ];
  // 层级制：机制强度 = 1 + (等级-1)×0.35，3 级起叠加共鸣倍率
  const MECH_TRIGGER = { mine: 'onTick', summon: 'onTick' };
  function bondMult(gearOrG, mech) {
    const n = (gearOrG && gearOrG.mechLv) ? (gearOrG.mechLv[mech] || 0) : (mechCounts(gearOrG)[mech] || 0);
    let m = 1;
    for (const t of BOND_TIERS) if (n >= t.need) m = t.mult;
    return m;
  }
  function activeBonds(gear) {
    const c = mechCounts(gear), out = [];
    for (const k in c) {
      let tier = null;
      for (const t of BOND_TIERS) if (c[k] >= t.need) tier = t;
      if (tier && MECHANICS[k]) out.push({ mech: k, name: MECHANICS[k].name + '·' + tier.label, count: c[k], mult: tier.mult, atk: tier.atk });
    }
    return out;
  }

  /* ============================================================
     属性重算
     ============================================================ */
  function recalc(g) {
    const p = g.player, u = g.up;
    let atk = TUNE.baseAtk, hp = TUNE.baseHp, crit = TUNE.baseCrit,
      critdmg = TUNE.baseCritdmg, speed = TUNE.baseSpeed, aspeed = 0,
      range = TUNE.baseRange, dr = 0, thorns = 0, xpPct = 0;
    // 装备只提供机制修饰，不提供数值；基础属性随等级成长
    const lvBonus = 1 + (g.level - 1) * 0.26;
    atk *= lvBonus; hp *= lvBonus;
    // 汇总装备的机制修饰符
    g.mods = {};
    for (const s of SLOTS) {
      const t = itemTotals(g.gear[s]);
      for (const k in t) g.mods[k] = (g.mods[k] || 0) + t[k];
    }
    atk += u.atk; hp += u.hp; crit += u.crit; critdmg += u.critdmg; aspeed += u.aspeed; speed += u.speed;
    range += (u.range || 0);
    // 诅咒减益（按百分比乘算）
    const cur = { hp: 0, speed: 0, dr: 0, aspeed: 0, range: 0 };
    for (const s of SLOTS) {
      const it = g.gear[s];
      if (!it || !it.curse) continue;
      const c = CURSES.find(x => x.id === it.curse);
      if (!c || !c.mul) continue;
      for (const k in c.mul) cur[k] = (cur[k] || 0) + c.mul[k];
    }
    if (cur.hp) hp *= (1 + cur.hp / 100);
    if (cur.speed) speed *= (1 + cur.speed / 100);
    if (cur.aspeed) aspeed *= (1 + cur.aspeed / 100);
    if (cur.range) range *= (1 + cur.range / 100);
    if (cur.dr) dr += cur.dr;
    /* 续航类机制：再生 / 荆棘 / 铁壁（按件数叠加，受觉醒强化）
       这里必须先同步 mechCounts 再读：原来 mechCounts 是在本函数末尾才由 mechLv 覆盖的，
       于是刚点完「铁壁强化」的那一次重算用的还是上一轮的件数，减伤要等下一次 recalc
       才变化（面板上看起来像"点了没反应"）。 */
    g.mechCounts = Object.assign({}, g.mechLv || {});
    {
      const mc0 = g.mechCounts;
      const nRegen = mc0.regen || 0, nThorns = mc0.thorns || 0, nGuard = mc0.guard || 0;
      g.res.regenPct = nRegen > 0 ? (0.030 + (nRegen - 1) * 0.015) * (g.awake === 'regen' ? 2 : 1) : 0;
      g.res.thornsPct = nThorns > 0 ? (0.40 + (nThorns - 1) * 0.15) * (g.awake === 'thorns' ? 2 : 1) : 0;
      g.res.thornsLeech = nThorns > 0 ? (0.15 + (nThorns - 1) * 0.08) * (g.awake === 'thorns' ? 1.5 : 1) : 0;
      // 铁壁：每件 6%（原 5%），上限 45%（原 30%）——减伤本身是全场最强的杠杆，
      // 但它必须真的能换来站桩时间，否则就是个负收益陷阱（实测见 sim-sustain.js）
      const guardCap = g.awake === 'guard' ? 0.60 : 0.45;
      dr += Math.min(guardCap * 100, nGuard * 6);
    }
    g.res.dr = Math.min(0.6, dr / 100); g.res.thorns = thorns;
    g.up.xpMult = (1 + xpPct / 100);
    // 套装：2 件 / 4 件
    g._setLifesteal = 0; g._setCritSplash = false; g._setThorns = 0; g._setBounce = false;
    const sc = {};
    for (const s2 of SLOTS) { const it = g.gear[s2]; if (it && it.setId) sc[it.setId] = (sc[it.setId] || 0) + 1; }
    g.sets = [];
    for (const st of SETS) {
      const n = sc[st.id] || 0;
      if (n < 2) continue;
      g.sets.push({ id: st.id, name: st.name, n, color: st.color, b2: st.b2, b4: n >= 3 ? st.b4 : null });
      if (st.id === 'blood') { g.mods.split = (g.mods.split || 0) + 1; if (n >= 3) g._setLifesteal = 0.10; }
      if (st.id === 'shadow') { g.mods.pierce = (g.mods.pierce || 0) + 1; if (n >= 3) g._setCritSplash = true; }
      if (st.id === 'stone') { g.mods.aoe = (g.mods.aoe || 0) + 25; if (n >= 3) g._setThorns = 0.7; }
      if (st.id === 'storm') { g.mods.chain = (g.mods.chain || 0) + 1; if (n >= 3) { g.mods.projectiles = (g.mods.projectiles || 0) + 1; g._setBounce = true; } }
    }
    // 档位强度：1 档能到 10 层，2 档 20 层，3 档 30 层
    const _bt = bestTier(g);
    // 档位不再用断崖倍率（2→3 档曾是 1.6→4.2 的 2.6 倍跳变，凑齐两件就瞬间无敌）
    // 改为按已装备特效数量平滑成长：每多一件机制 +42%，武器不匹配则大幅削弱
    // 层级制：特效总等级越高越强（每级 +22%，6 级封顶）
    let _mechN = 0;
    const _lvS = g.mechLv || {};
    for (const k in _lvS) _mechN += _lvS[k];
    _mechN = Math.min(6, _mechN);
    atk *= _bt.tier > 0 ? (1 + _mechN * 0.22) : 0.45;
    // 机制代价：每个机制自带负面修正，按件数叠加（堆同一机制要付双倍代价）
    let mcAtk = 0, mcHp = 0, mcAsp = 0, mcRng = 0, mcSpd = 0, mcCrit = 0;
    for (const k0 in _lvS) {
      const n0 = _lvS[k0];
      if (!n0) continue;
      const M0 = MECHANICS[k0];
      if (!M0 || !M0.cost) continue;
      const c0 = M0.cost;
      // 层级越高代价越大（每级叠加）
      mcAtk += (c0.atk || 0) * n0; mcHp += (c0.hp || 0) * n0; mcAsp += (c0.aspeed || 0) * n0;
      mcRng += (c0.range || 0) * n0; mcSpd += (c0.speed || 0) * n0; mcCrit += (c0.crit || 0) * n0;
    }
    if (mcAtk) atk *= 1 + mcAtk / 100;
    if (mcHp) hp *= 1 + mcHp / 100;
    if (mcAsp) aspeed += mcAsp;
    if (mcSpd) speed *= 1 + mcSpd / 100;
    if (mcCrit) crit += mcCrit;
    g.mechCost = { atk: mcAtk, hp: mcHp, aspeed: mcAsp, range: mcRng, speed: mcSpd, crit: mcCrit };
    g.buildTier = _bt.tier;
    g.buildStyle = _bt.style;
    if ((_bt.tier || 0) > (g.maxTier || 0)) g.maxTier = _bt.tier;
    if (g.swiftT > 0) aspeed += 100;
    if (hasUnique(g, 'greed')) { hp *= 0.85; aspeed += 30; }
    atk *= (u.atkMult || 1); hp *= (u.hpMult || 1);
    if (u.master) atk *= 1.55;   // 流派精通：额外 +55% 攻击
    if (g._greedStacks) atk *= 1 + g._greedStacks * 0.004;   // 贪婪累积
    // 淬炼强化（上限见 UPG_TYPES）
    if (g.up.atk) atk *= 1 + g.up.atk * 0.09;
    if (g.up.hp) hp *= 1 + g.up.hp * 0.14;
    if (g.up.crit) crit += g.up.crit * 4;
    if (g.up.aspeed) aspeed += g.up.aspeed * 7;
    // 共鸣全局加成
    g.bonds = activeBonds(g.gear);
    let atkMult = 1;
    for (const b of g.bonds) if (b.atk > atkMult - 1) atkMult = 1 + b.atk;
    atk *= atkMult;
    // 联动：每个 +8% 攻击
    if (g.syn && g.syn.size) atk *= (1 + g.syn.size * 0.08);
    // 开局特性
    const pkf = g.perkFx || {};
    if (pkf.atkMul) atk *= pkf.atkMul;
    if (pkf.hpMul) hp *= pkf.hpMul;
    if (pkf.critAdd) crit += pkf.critAdd;
    if (pkf.speedMul) speed *= pkf.speedMul;
    if (pkf.aspeedAdd) aspeed += pkf.aspeedAdd;
    if (pkf.rangeMul) range *= pkf.rangeMul;
    if (pkf.drAdd) dr += pkf.drAdd;
    p.atk = Math.round(atk);
    p.maxHp = Math.round(hp);
    // 暴击率溢出转暴伤（鼓励配比，而不是无脑堆一个）
    let critOver = 0;
    if (crit > 60) { critOver = crit - 60; crit = 60; }
    p.crit = clamp(crit, 0, 60);
    p.critdmg = clamp(critdmg + critOver * 1.0, 100, 420);
    // 攻速到达上限后，多余攻速转攻击力
    const maxAsp = (TUNE.atkInterval / 0.26 - 1) * 100;
    if (aspeed > maxAsp) {
      const over = aspeed - maxAsp;
      atk *= 1 + (over / 100) * 0.25;
      aspeed = maxAsp;
    }
    p.speed = speed;
    p.range = range * (1 + (g.mods.range || 0) / 100);
    p.atkInterval = Math.max(0.26, TUNE.atkInterval / (1 + aspeed / 100));
    p.hp = clamp(p.hp, 0, p.maxHp);
    g.mechCounts = Object.assign({}, g.mechLv || {});   // 层级制：特效等级即“件数”
    // 武器流派：决定射程、基础间隔、攻击形态
    const wpn = (g.gear.weapon && g.gear.weapon.weapon) || 'slash';
    g.weapon = wpn;
    const W = WEAPONS[wpn] || WEAPONS.slash;
    // 武器决定基础射程，装备的"攻击范围"词条在其上叠加（此前被这一行覆盖，词条完全无效）
    p.range = Math.min(W.range * 2.1, W.range * (1 + (g.mods.range || 0) / 100));   // 射程封顶 210%，防止后期全屏
    if (mcRng) p.range *= 1 + mcRng / 100;
    p.atkInterval = Math.max(0.20, W.interval / (1 + aspeed / 100 + (g.mods.rate || 0) / 100));
    p.weaponMult = W.mult;
    // 收集武器专属辅助（只认与当前武器匹配的）
    g.wmods = new Set();
    for (const s2 of SLOTS) {
      const it2 = g.gear[s2];
      if (!it2 || !it2.wmod) continue;
      const wm = WEAPON_MODS[it2.wmod];
      if (wm && wm.weapon === wpn) g.wmods.add(it2.wmod);
    }
    // 攻击形态完全由装备决定（横扫/回旋斩）
    g.up.sweep = false; g.up.whirl = false;
    for (const s2 of SLOTS) {
      const it2 = g.gear[s2];
      if (!it2 || !it2.form) continue;
      if (it2.form === 'sweep') g.up.sweep = true;
      else if (it2.form === 'whirl') g.up.whirl = true;
    }
    // 联动 + 觉醒
    const mcS = g.mechCounts;
    g.syn = new Set();
    for (const sy of SYNERGY) if ((mcS[sy.a] || 0) > 0 && (mcS[sy.b] || 0) > 0) g.syn.add(sy.id);
    g.awake = null;
    for (const k in mcS) if (mcS[k] >= 3) g.awake = k;   // 4 槽全堆同机制代价过高，3 件即可觉醒
    // 流派判定
    g.style = null;
    for (const st of STYLES) {
      if (st.need.every(m => (mcS[m] || 0) > 0)) { g.style = st.id; break; }
    }
    // 资源上限随机制强化
    const mc0 = g.mechCounts;
    g.res.comboMax = (mc0.combo || 0) > 0 ? TUNE.comboMax + u.comboMax : 0;
    if (!g.res.comboMax) g.res.combo = 0;
    const shieldGrow = 1 + (g.level - 1) * 0.16;   // 护盾上限随等级成长，不再是死数 40
    // shieldMaxBase：本件以外的所有来源（等级/天赋/协同）算出的基准，EXEC.shield 每次按基准重算，不再覆盖掉成长
    g.res.shieldMaxBase = (mc0.shield || 0) > 0 ? Math.round(TUNE.shieldMax * (1 + u.shieldBonus) * shieldGrow * ((g.perkFx && g.perkFx.shieldMul) || 1)) : 0;
    if (g.syn.has('summonShield') && g.res.shieldMaxBase > 0) g.res.shieldMaxBase = Math.round(g.res.shieldMaxBase * 1.6);   // 共生
    g.res.shieldMax = g.res.shieldMaxBase;
    if (!g.res.shieldMax) g.res.shield = 0;
    return p;
  }

  /* ============================================================
     伤害与死亡
     ============================================================ */
  function dealDamage(g, e, raw, opts) {
    if (!e || e.hp <= 0) return 0;
    let dmg = Math.max(1, Math.round(raw));
    const crit = !!(opts && opts.crit);
    const p0 = g.player;
    // 传说：处决（残血敌人双倍）
    if (hasUnique(g, 'executioner') && e.hp / e.maxHp < 0.3) {
      dmg = Math.round(dmg * 2);
      if (!g.noFx && g.fxRng() < 0.6) {
        pushFx(g, { t: 'execute', x: e.x, y: e.y, life: 0.28, max: 0.28 });
        pushFx(g, { t: 'text', x: e.x, y: e.y - e.r - 12, txt: '处决', color: '#ff5a5a', life: 0.7, max: 0.7 });
      }
    }
    // 传说：猎杀（被标记目标额外 +50%）
    if (hasUnique(g, 'hunter') && g._hunt === e) dmg = Math.round(dmg * 1.5);
    // 传说：狂怒（生命越低攻击越高）
    if (hasUnique(g, 'berserk')) {
      const lost = 1 - Math.max(0, p0.hp / p0.maxHp);
      dmg = Math.round(dmg * (1 + lost * 0.6));
    }
    // 传说：血契（伤害转生命）
    if (hasUnique(g, 'vampire')) {
      const heal = dmg * 0.04;
      const over = healPlayer(g, heal, '传说·血族').over;
      if (over > 0 && g.res) {
        const cap = Math.max(40, g.res.shieldMax || 0);   // 护盾上限已随等级成长
        const bs = g.res.shield || 0;
        g.res.shield = Math.min(cap, (g.res.shield || 0) + over);
        recSurv(g, 'shield', '传说·血族溢出', (g.res.shield || 0) - bs);
        pushFx(g, { t: 'ring', x: p0.x, y: p0.y, color: '#8ab4ff', life: 0.3, max: 0.3, r: 24 });
      }
      if (!g.noFx && g.fxRng() < 0.45) {
        pushFx(g, { t: 'mote', x: e.x, y: e.y, tx: p0.x, ty: p0.y, color: '#ff5c8a', r: 2.4,
          bend: (g.fxRng() - 0.5) * 0.5, life: 0.34, max: 0.34 });
      }
    }
    // 传说：霜缚（命中减速）
    if (hasUnique(g, 'frost')) {
      e.slowT = Math.max(e.slowT || 0, 1.2);
      if (!g.noFx && g.fxRng() < 0.55) pushFx(g, { t: 'frostBurst', x: e.x, y: e.y, rot: g.fxRng() * 6.283, life: 0.3, max: 0.3 });
    }
    // 传说：雷鸣（暴击放电）
    if (crit && hasUnique(g, 'thunder') && !(opts && opts.noChain)) {
      for (const e2 of g.enemies.slice()) {
        if (e2 && e2.hp > 0 && e2 !== e && dist(e2, e) <= 70) {
          pushFx(g, { t: 'lightning', x: e.x, y: e.y, x2: e2.x, y2: e2.y, life: 0.16, max: 0.16 });
          dealDamage(g, e2, dmg * 0.5, { silent: false, noChain: true, src: '传说·雷鸣' });
        }
      }
      pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#8fd0ff', life: 0.25, max: 0.25, r: 70 });
    }
    e.hp -= dmg; e.flash = 0.14;
    if (g._surv) g._surv.dealt += dmg;   // 测试用：累计总输出
    // 测试用：伤害来源归因（仅在 g._dmgBy 存在时记录，正式流程不设此字段，不影响数值）
    if (g._dmgBy) {
      const src = (opts && opts.src) || g._curSrc || '其他';
      const o = g._dmgBy[src] || (g._dmgBy[src] = { dmg: 0, hits: 0, crit: 0, kills: 0, overkill: 0 });
      o.dmg += dmg; o.hits++; if (crit) o.crit++;
      if (e.hp <= 0) { o.kills++; o.overkill += Math.max(0, -e.hp); }
    }
    // 击退（毒等持续伤害不推怪）
    const p = g.player;
    const dx = e.x - p.x, dy = e.y - p.y;
    if (!opts || !opts.noKnock) {
      const dl = Math.sqrt(dx * dx + dy * dy) || 1;
      const kb = Math.min(14, 3 + dmg * 0.08) * (crit ? 1.6 : 1);
      e.kx = (e.kx || 0) + dx / dl * kb;
      e.ky = (e.ky || 0) + dy / dl * kb;
    }
    // 屏幕震动
    if (crit) g.shake = Math.min(9, (g.shake || 0) + 2.6);
    else if (dmg > p.atk * 2) g.shake = Math.min(9, (g.shake || 0) + 1.1);
    // 血花粒子（纯表现，走 fxRng；noFx 时不消耗任何随机数）
    if (!g.noFx) {
      const nSp = crit ? 5 : 3;
      for (let i = 0; i < nSp; i++) {
        const a = Math.atan2(dy, dx) + (g.fxRng() - 0.5) * 1.6;
        const sp = 90 + g.fxRng() * 130;
        pushFx(g, { t: 'spark', x: e.x, y: e.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          color: crit ? '#ffd75c' : '#ff6a5a', life: 0.34, max: 0.34, r: 1.6 + g.fxRng() * 1.6 });
      }
      if (!opts || !opts.silent) {
        pushFx(g, { t: 'text', x: e.x + (g.fxRng() - 0.5) * 22, y: e.y - e.r - 4, txt: String(Math.round(dmg)),
          color: crit ? '#ffd75c' : '#ffffff', life: 0.8, max: 0.8, crit, pop: 1 });
      }
    }
    if (g._dmgN != null) g._dmgN++;   // 技能命中统计（测试用，正式流程不设此字段）
    if (e.hp <= 0) killEnemy(g, e);
    return dmg;
  }

  /* 自身范围技的实际生效半径：技能自带 radius 与普攻射程取大，
     否则近距武器（射程 > 半径）的怪永远站在圈外，大招既放不出也打不到 */
  function selfRadius(p, s) {
    const r = s.radius || 60;
    return s.hitAll || s.id === 'storm' || s.id === 'bladeStorm' ? Math.max(r, p.range * 1.05) : r;
  }

  /* 测试用：生存数值统计（治疗 / 护盾 / 承伤 / 减免）。
     仅在 g._surv 存在时记录，正式流程不设此字段，不影响任何数值。 */
  function recSurv(g, kind, src, amt) {
    if (!g._surv) return;
    const m = g._surv[kind] || (g._surv[kind] = {});
    const o = m[src] || (m[src] = { amt: 0, n: 0 });
    o.amt += amt; o.n++;
    if (kind === 'raw' && amt > (g._surv.maxHit || 0)) g._surv.maxHit = amt;
  }

  // 测试用：记录技能没能释放的原因（仅在 g._skStat 存在时生效，正式流程不设此字段，不影响数值）
  function skWhy(g, k) {
    if (!g._skStat) return;
    const w = g._skStat.why || (g._skStat.why = {});
    const key = g._skSite ? g._skSite + '｜' + k : k;
    w[key] = (w[key] || 0) + 1;
  }

  /* 武器基础技能结算：挑一个冷却就绪的技能释放，各技能效果互不相同 */
  function applyWeaponSkill(g, p, near, dmg, isCrit, sks) {
    if (!sks || !sks.length) return;
    // 测试用：技能尝试/未释放原因统计（仅在 g._skStat 存在时记录，正式流程不设此字段）
    if (g._skStat) {
      g._skStat.try++;
      const tb = g._skStat.tryBy || (g._skStat.tryBy = {});
      const site = g._skSite || '未标记';
      tb[site] = (tb[site] || 0) + 1;
    }
    // 技能动作没播完不放下一个，避免多个技能叠在一起
    if (g.time < (p.skLock || 0)) { skWhy(g, '动作未播完'); return; }
    if (!near || near.hp <= 0) {
      // 主目标已死：只能另选「攻击范围内」的怪，避免技能打到射程外的目标
      near = nearestEnemy(g);
      if (near && dist(near, p) > p.range + near.r) near = null;
    }
    if (!near) { skWhy(g, '范围内无怪'); return; }
    const cd = p.skCd || (p.skCd = {});
    let pool = [], total = 0;
    for (const s of sks) {
      if (g.time < (cd[s.id] || 0)) { skWhy(g, s.name + '·冷却中'); continue; }
      // 释放条件：目标在普攻射程附近即可（技能自己的 rmul 只决定效果范围，不当硬门槛）
      if (!s.self && near && dist(near, p) > p.range * 1.1 + near.r) { skWhy(g, s.name + '·目标过远'); continue; }
      // 位移技能（突进/突刺）只在近战流派 + 普攻够不到时使用
      if ((s.rmul || 1) >= 1.8) {
        if (g.weapon !== 'slash' && g.weapon !== 'whirl') { skWhy(g, s.name + '·远程不突进'); continue; }   // 远程流派不突进，保持站位
        if (near && dist(near, p) <= p.range) { skWhy(g, s.name + '·够得着不用冲'); continue; }               // 够得到就不用冲
        let crowd = 0;                                                // 怪多时不主动冲进包围圈
        for (const e3 of g.enemies) if (e3 && e3.hp > 0 && dist(e3, p) <= p.range * 2.5) crowd++;
        if (crowd > 3) { skWhy(g, s.name + '·周围怪太多'); continue; }
      }
      // 自身范围技（剑舞/千刃/旋风斩/飞刀风暴）：周围没怪就别浪费 CD
      if (s.self) {
        let cntS = 0;
        const rr = selfRadius(p, s);   // 与技能实际生效半径一致，避免门槛比伤害范围还大
        for (const e4 of g.enemies) { if (e4 && e4.hp > 0 && dist(e4, p) <= rr + e4.r) { cntS++; if (cntS >= 2) break; } }
        if (cntS < 1) { skWhy(g, s.name + '·身边无怪'); continue; }
      }
      // 后跃只在被围住时才用，否则单怪时会自己跳开又冲回来
      if (s.id === 'blink') {
        let around = 0;
        for (const e2 of g.enemies) if (e2 && e2.hp > 0 && dist(e2, p) <= p.range) around++;
        if (around < 2) { skWhy(g, s.name + '·没被围'); continue; }
      }
      pool.push(s); total += (s.w || 1);
    }
    if (!pool.length) { if (g._skStat) g._skStat.noPool++; return; }
    let r = g.rng() * total, sk = pool[pool.length - 1];
    for (const s of pool) { r -= (s.w || 1); if (r <= 0) { sk = s; break; } }
    cd[sk.id] = g.time + sk.cd;
    g._curSkill = sk.name;
    g._curSrc = sk.name;   // 测试用：技能伤害归因
    if (g._castBy) g._castBy[sk.name] = (g._castBy[sk.name]||0) + 1;
    // 手感：技能按 CD 分档给屏幕震动 + 顿帧 + 手机振动
    if (!g.noFx) {
      const big = sk.cd >= 9, mid = sk.cd >= 5 && sk.cd < 9;
      g.shake = Math.min(14, (g.shake || 0) + (big ? 9 : mid ? 3.6 : 1.4));
      if (big) {
        g.hitstop = Math.max(g.hitstop || 0, 0.075);
        g.flash = Math.max(g.flash || 0, 0.6);
      } else if (mid) {
        g.hitstop = Math.max(g.hitstop || 0, 0.032);
      }
    }
    if (g.skillStats) {
      const _st = g.skillStats[sk.id] || (g.skillStats[sk.id] = { name: sk.name, cast: 0, hits: 0, zero: 0 });
      _st.cast++;
      g._dmgN = 0;
    }
    p.skLock = g.time + (sk.lock || 0.5);   // 全局施法后摇
    playAction(g, p, SKILL_ANIM[sk.id] || 'atk0');   // 施法动作（与上一个动作姿态衔接）
    // 技能效果距离：至少够到当前目标，再叠加各自的射程倍率
    // 技能范围：至少够到当前目标，但最多不超过射程 2 倍（防止击退把 near 推远后范围无限膨胀）
    const sR = Math.min(Math.max(p.range * (sk.rmul || 1), near ? dist(near, p) + near.r + 6 : 0), p.range * 2.0);
    // 传说：共鸣（释放技能叠层）
    if (hasUnique(g, 'resonance')) {
      g._resLayers = Math.min(5, (g._resLayers || 0) + 1);
      g._resT = 3;
      pushFx(g, { t: 'resonance', x: p.x, y: p.y, n: g._resLayers, life: 0.5, max: 0.5 });
    }
    // 技能名飘字：让玩家明确看到「技能放出来了」，而不是以为只有普攻
    pushFx(g, { t: 'text', x: p.x, y: p.y - 34, txt: sk.name, color: '#cfe8ff', life: 0.65, max: 0.65, big: true });

    // 多段挥砍的技能把伤害排到各自出手帧，命中统计改由 swingCaster 汇总
    let defer = null;

    if (sk.id === 'dash') {
      // 短剑·突进：位移类，0 次挥砍（不附带伤害）。朝目标冲刺，目标越远冲得越远，用来够普攻够不到的怪
      const ox = p.x, oy = p.y;
      const need = dist(near, p) - p.range * 0.55;
      const step = Math.max(sk.dist, Math.min(need, p.range * 1.6));
      p.x += Math.cos(p.face) * step;
      p.y += Math.sin(p.face) * step;
      // 残影拖尾：沿冲刺路径留 5 道渐隐身影，逐帧错开出现，强化速度感
      for (let i = 1; i <= 5; i++) {
        const t2 = i / 6;
        pushFx(g, { t: 'afterimage', x: ox + (p.x - ox) * t2, y: oy + (p.y - oy) * t2, life: 0.16 + i * 0.02, max: 0.26, delay: (i - 1) * 0.014 });
      }
      pushFx(g, { t: 'line', x: ox, y: oy, x2: p.x, y2: p.y, color: '#cfe8ff', life: 0.22, max: 0.22, w: 1.6 });
      // 蹬地冲击环放到身后起点，避免在玩家身上凭空冒圈
      pushFx(g, { t: 'ring', x: ox, y: oy, color: '#cfe8ff', life: 0.24, max: 0.24, r: 22 });
      pushFx(g, { t: 'spark', x: ox, y: oy, ang: p.face + Math.PI, r: 2, color: '#cfe8ff', life: 0.16, max: 0.16 });
    } else if (sk.id === 'flurry') {
      // 短剑·连斩：挥 3 下（一撩 → 一扫 → 正面直刺）。出手时刻取 flurry 动作的 hit 标记，
      // 刀光、火花、伤害排在同一帧；总倍率仍是 240%，拆成每刀 80%。
      const H = swingTimes('flurry');
      const per = dmg * sk.mult / H.length;
      const SHAPE = [[1, -0.62], [2, 0.62], [0, 0]];   // [刀光形态, 相对朝向偏角]
      defer = swingCaster(g, H, sk.name, g.skillStats ? g.skillStats[sk.id] : null);
      for (let i = 0; i < H.length; i++) {
        const vi = SHAPE[i % SHAPE.length][0], off = SHAPE[i % SHAPE.length][1];
        const last = (i === H.length - 1);
        defer(H[i], function () {
          // 目标已死就转到最近的敌人，别让后面的刀凭空砍空
          let t2 = (near && near.hp > 0 && g.enemies.indexOf(near) >= 0) ? near : null;
          if (!t2) {
            let bd = 1e9;
            for (const e of g.enemies) {
              if (!e || e.hp <= 0) continue;
              const d2 = dist(e, p);
              if (d2 < bd) { bd = d2; t2 = e; }
            }
          }
          if (!t2 || dist(t2, p) > sR + t2.r) return;
          dealDamage(g, t2, per, { crit: isCrit });
          const dd = dist(t2, p);
          pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face + off, dist: dd, variant: vi,
                      big: last, life: 0.15 + i * 0.01, max: 0.15 + i * 0.01 });
          pushFx(g, { t: 'spark', x: t2.x, y: t2.y, ang: p.face + off, r: 2.2 + (i % 2) * 0.4,
                      color: last ? '#ffffff' : '#eaf6ff', life: 0.18, max: 0.18 });
        });
      }
    } else if (sk.id === 'blink') {
      // 短剑·后跃：向远离目标方向闪身，脱离包围
      const a = Math.atan2(near.y - p.y, near.x - p.x);
      const ox2 = p.x, oy2 = p.y;
      p.x -= Math.cos(a) * sk.dist;
      p.y -= Math.sin(a) * sk.dist;
      pushFx(g, { t: 'line', x: ox2, y: oy2, x2: p.x, y2: p.y, color: '#9adcff', life: 0.28, max: 0.28 });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#9adcff', life: 0.32, max: 0.32, r: 34 });
    } else if (sk.id === 'quake') {
      // 战斧·震地：主目标周围一圈溅射并击退
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;   // 主目标同样吃伤害
        if (dist(e, near) > sk.radius + e.r) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: false });
        const dd = Math.max(1, dist(e, near));
        e.kx += (e.x - near.x) / dd * sk.knock;
        e.ky += (e.y - near.y) / dd * sk.knock;
      }
      pushFx(g, { t: 'ring', x: near.x, y: near.y, color: '#ffb07a', life: 0.3, max: 0.3, r: sk.radius });
    } else if (sk.id === 'whirlwind') {
      // 战斧·旋风斩：以自身为圆心 360° 全打
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;   // 主目标同样吃伤害
        if (dist(e, p) > p.range + e.r) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
        const dd = Math.max(1, dist(e, p));
        e.kx += (e.x - p.x) / dd * sk.knock;
        e.ky += (e.y - p.y) / dd * sk.knock;
      }
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#ffb07a', life: 0.32, max: 0.32, r: p.range });
      pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face + 1.6, dist: p.range * 0.9, life: 0.2, max: 0.2, big: true });
      pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face - 1.6, dist: p.range * 0.9, life: 0.2, max: 0.2, big: true });
    } else if (sk.id === 'cleave') {
      // 战斧·重劈：主目标吃一发超重击
      if (near.hp > 0) dealDamage(g, near, dmg * sk.mult, { crit: true });
      pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face, dist: dist(near, p) + 8, life: 0.22, max: 0.22, big: true });
      pushFx(g, { t: 'ring', x: near.x, y: near.y, color: '#ffd75c', life: 0.22, max: 0.22, r: near.r * 2 });
    } else if (sk.id === 'backstab') {
      // 匕首·背刺：必定暴击的追加一击
      if (near.hp > 0) dealDamage(g, near, dmg * sk.mult, { crit: true });
      pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face, dist: dist(near, p), life: 0.16, max: 0.16, big: true });
    } else if (sk.id === 'poison') {
      // 匕首·毒刃：中毒持续掉血
      near.poisonT = sk.dur;
      near.poisonDmg = Math.max(1, dmg * sk.mult * 0.5);
      near.poisonTick = 0;
      pushFx(g, { t: 'ring', x: near.x, y: near.y, color: '#7dff9b', life: 0.3, max: 0.3, r: near.r * 2.4 });
      pushFx(g, { t: 'text', x: near.x, y: near.y - near.r - 6, txt: '中毒', color: '#7dff9b', life: 0.8, max: 0.8 });
    } else if (sk.id === 'storm') {
      // 短剑·剑舞 / 匕首·千刃：旋身一圈挥 sk.hits 下，每刀落在 bladeDance 标了 hit 的那一帧。
      // 判定仍是环身（每刀打范围内全部敌人），只是结算分散到 4 个出手帧，
      // 于是每刀各有一条刀光和飘字，旋身的后半圈也不再空着。
      const _rad = selfRadius(p, sk);
      const H = swingTimes('bladeDance', sk.hits);
      defer = swingCaster(g, H, sk.name, g.skillStats ? g.skillStats[sk.id] : null);
      // 旋转气流（螺旋旋臂）+ 双层冲击环，突出「旋斩」感
      pushFx(g, { t: 'whirl', x: p.x, y: p.y, r: sk.radius, life: 0.38, max: 0.38 });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#b8ffcf', life: 0.32, max: 0.32, r: sk.radius });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#e6fffa', life: 0.5, max: 0.5, r: sk.radius * 1.12 });
      for (let i = 0; i < H.length; i++) {
        defer(H[i], function () {
          const aa = p.face + i * 1.571 + 0.32;   // 落刀瞬间的朝向，四刀才真的跟着身转
          for (const e of g.enemies.slice()) {
            if (!e || e.hp <= 0) continue;
            if (dist(e, p) > _rad + e.r) continue;
            dealDamage(g, e, dmg * sk.mult, { crit: false });
          }
          pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: aa, dist: _rad * (0.78 + (i % 2) * 0.12),
                      variant: i % 3, big: true, life: 0.18, max: 0.18 });
          pushFx(g, { t: 'spark', x: p.x + Math.cos(aa) * _rad * 0.82, y: p.y + Math.sin(aa) * _rad * 0.82,
                      ang: aa, r: 2, color: '#e6fffa', life: 0.2, max: 0.2 });
        });
      }
    } else if (sk.id === 'pierce') {
      // 长枪·贯穿：沿朝向一条直线
      const fx = Math.cos(p.face), fy = Math.sin(p.face);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;   // 主目标也要吃贯穿伤害（之前被 skip，导致单怪时 0 命中）
        const rx = e.x - p.x, ry = e.y - p.y;
        const proj = rx * fx + ry * fy;
        if (proj < 0 || proj > sR) continue;
        if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * sR, y2: p.y + fy * sR, color: '#a8d8ff', life: 0.18, max: 0.18 });
    } else if (sk.id === 'charge') {
      // 长枪·突刺：向前冲锋，沿途敌人受伤
      const fx = Math.cos(p.face), fy = Math.sin(p.face);
      const need = dist(near, p) - p.range * 0.6;
      const step = Math.max(sk.dist, Math.min(need, p.range * 1.5));
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;   // 主目标同样吃伤害
        const rx = e.x - p.x, ry = e.y - p.y;
        const proj = rx * fx + ry * fy;
        if (proj < 0 || proj > step) continue;
        if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * step, y2: p.y + fy * step, color: '#8fd0ff', life: 0.22, max: 0.22 });
      p.x += fx * step; p.y += fy * step;
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#8fd0ff', life: 0.22, max: 0.22, r: 22 });
    } else if (sk.id === 'sweep2') {
      // 长枪·回马枪：前后各一道直线
      for (const dir of [1, -1]) {
        const fx = Math.cos(p.face) * dir, fy = Math.sin(p.face) * dir;
        for (const e of g.enemies.slice()) {
          if (!e || e.hp <= 0) continue;   // 主目标同样吃伤害
          const rx = e.x - p.x, ry = e.y - p.y;
          const proj = rx * fx + ry * fy;
          if (proj < 0 || proj > sR) continue;
          if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
          dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
        }
        pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * sR, y2: p.y + fy * sR, color: '#a8d8ff', life: 0.2, max: 0.2 });
      }
    /* ---- 远程 / 法术武器技能 ---- */
    } else if (sk.id === 'pierceArrow') {
      // 长弓·贯穿箭：一条直线穿透
      const fx = Math.cos(p.face), fy = Math.sin(p.face);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        const rx = e.x - p.x, ry = e.y - p.y;
        const proj = rx * fx + ry * fy;
        if (proj < 0 || proj > sR) continue;
        if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * sR, y2: p.y + fy * sR, color: '#ffe0a0', life: 0.2, max: 0.2 });
      pushFx(g, { t: 'bolt', kd: 'bow', x0: p.x, y0: p.y, x1: p.x + fx * sR, y1: p.y + fy * sR, c: '#ffd890', c2: '#fff4d0', life: 0.17, max: 0.17, big: true });
    } else if (sk.id === 'tripleShot') {
      // 长弓·三连射：三支扇形箭
      for (let k = -1; k <= 1; k++) {
        const ang = p.face + k * 0.24;
        const fx = Math.cos(ang), fy = Math.sin(ang);
        for (const e of g.enemies.slice()) {
          if (!e || e.hp <= 0) continue;
          const rx = e.x - p.x, ry = e.y - p.y;
          const proj = rx * fx + ry * fy;
          if (proj < 0 || proj > sR) continue;
          if (Math.abs(rx * fy - ry * fx) > 15 + e.r * 0.5) continue;
          dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
        }
        pushFx(g, { t: 'bolt', kd: 'bow', x0: p.x, y0: p.y, x1: p.x + fx * sR, y1: p.y + fy * sR, c: '#ffd890', c2: '#fff4d0', life: 0.18, max: 0.18 });
      }
    } else if (sk.id === 'arrowRain') {
      // 长弓·箭雨：目标周围落下 4 波箭
      for (let i = 0; i < sk.hits; i++) {
        const ox = near.x + (g.rng() - 0.5) * sk.radius * 1.5;
        const oy = near.y + (g.rng() - 0.5) * sk.radius * 1.5;
        for (const e of g.enemies) {
          if (!e || e.hp <= 0) continue;
          if (Math.hypot(e.x - ox, e.y - oy) > 30 + e.r) continue;
          dealDamage(g, e, dmg * sk.mult, { crit: false, silent: i > 0 });
        }
        pushFx(g, { t: 'swordRain', x: ox, y: oy, r: 30, arrow: true, life: 0.3, max: 0.3 });
      }
    } else if (sk.id === 'headshot') {
      // 火枪·爆头：单发超高倍率 + 强击退
      if (near.hp > 0) dealDamage(g, near, dmg * sk.mult, { crit: true });
      const dd = Math.max(1, dist(near, p));
      near.kx += (near.x - p.x) / dd * 14;
      near.ky += (near.y - p.y) / dd * 14;
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: near.x, y2: near.y, color: '#ffe8b0', life: 0.14, max: 0.14 });
      pushFx(g, { t: 'ring', x: near.x, y: near.y, color: '#fff0c0', life: 0.26, max: 0.26, r: near.r * 3 });
      pushFx(g, { t: 'text', x: near.x, y: near.y - near.r - 8, txt: '爆头', color: '#ffd75c', life: 0.7, max: 0.7 });
    } else if (sk.id === 'scatter') {
      // 火枪·散弹：5 发锥形，近距离全中
      for (let k = -2; k <= 2; k++) {
        const ang = p.face + k * 0.16;
        const fx = Math.cos(ang), fy = Math.sin(ang);
        for (const e of g.enemies.slice()) {
          if (!e || e.hp <= 0) continue;
          const rx = e.x - p.x, ry = e.y - p.y;
          const proj = rx * fx + ry * fy;
          if (proj < 0 || proj > sR) continue;
          if (Math.abs(rx * fy - ry * fx) > 13 + e.r * 0.5) continue;
          dealDamage(g, e, dmg * sk.mult, { crit: false });
        }
        pushFx(g, { t: 'bolt', kd: 'gun', x0: p.x, y0: p.y, x1: p.x + fx * sR, y1: p.y + fy * sR, c: '#ffc070', c2: '#ffe8b0', life: 0.11, max: 0.11 });
      }
    } else if (sk.id === 'apRound') {
      // 火枪·穿甲弹：高速穿透，伤害不衰减
      const fx = Math.cos(p.face), fy = Math.sin(p.face);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        const rx = e.x - p.x, ry = e.y - p.y;
        const proj = rx * fx + ry * fy;
        if (proj < 0 || proj > sR) continue;
        if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * sR, y2: p.y + fy * sR, color: '#ffd08a', life: 0.2, max: 0.2 });
      pushFx(g, { t: 'bolt', kd: 'gun', x0: p.x, y0: p.y, x1: p.x + fx * sR, y1: p.y + fy * sR, c: '#ffc070', c2: '#ffe8b0', life: 0.2, max: 0.2, big: true });
    } else if (sk.id === 'fireball') {
      // 法杖·火球：落点小范围爆炸
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        if (dist(e, near) > sk.radius + e.r) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'meteor', x: near.x, y: near.y, r: sk.radius, life: 0.32, max: 0.32 });
      pushFx(g, { t: 'bolt', kd: 'staff', x0: p.x, y0: p.y, x1: near.x, y1: near.y, c: '#ffb070', c2: '#ffe0b0', life: 0.14, max: 0.14 });
    } else if (sk.id === 'frostNova') {
      // 法杖·冰霜新星：自身周围冻结减速
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        if (dist(e, p) > sk.radius + e.r) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: false });
        e.slowT = Math.max(e.slowT || 0, sk.slow);
      }
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#8fd8ff', life: 0.42, max: 0.42, r: sk.radius });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#e0f8ff', life: 0.3, max: 0.3, r: sk.radius * 0.62 });
    } else if (sk.id === 'arcaneBeam') {
      // 法杖·奥术洪流：直线贯穿
      const fx = Math.cos(p.face), fy = Math.sin(p.face);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        const rx = e.x - p.x, ry = e.y - p.y;
        const proj = rx * fx + ry * fy;
        if (proj < 0 || proj > sR) continue;
        if (Math.abs(rx * fy - ry * fx) > sk.width / 2 + e.r * 0.5) continue;
        dealDamage(g, e, dmg * sk.mult, { crit: isCrit });
      }
      pushFx(g, { t: 'line', x: p.x, y: p.y, x2: p.x + fx * sR, y2: p.y + fy * sR, color: '#c0a8ff', life: 0.24, max: 0.24 });
      pushFx(g, { t: 'bolt', kd: 'staff', x0: p.x, y0: p.y, x1: p.x + fx * sR, y1: p.y + fy * sR, c: '#c0a8ff', c2: '#f0e8ff', life: 0.22, max: 0.22, big: true });
    } else if (sk.id === 'fanBlades') {
      // 飞刀·刀扇：扇形 5 刀
      for (let k = 0; k < sk.n; k++) {
        const ang = p.face + (k - (sk.n - 1) / 2) * 0.2;
        const fx = Math.cos(ang), fy = Math.sin(ang);
        for (const e of g.enemies.slice()) {
          if (!e || e.hp <= 0) continue;
          const rx = e.x - p.x, ry = e.y - p.y;
          const proj = rx * fx + ry * fy;
          if (proj < 0 || proj > sR) continue;
          if (Math.abs(rx * fy - ry * fx) > 16 + e.r * 0.5) continue;
          dealDamage(g, e, dmg * sk.mult, { crit: false });
        }
        pushFx(g, { t: 'dagger', x: p.x, y: p.y, ang, dist: sR, life: 0.24, max: 0.24 });
      }
    } else if (sk.id === 'poisonDart') {
      // 飞刀·毒镖：命中并中毒
      if (near.hp > 0) {
        dealDamage(g, near, dmg * sk.mult, { crit: isCrit });
        near.poisonT = sk.dur;
        near.poisonDmg = Math.max(1, dmg * sk.mult * 0.55);
        near.poisonTick = 0;
      }
      pushFx(g, { t: 'dagger', x: p.x, y: p.y, ang: p.face, dist: dist(near, p), life: 0.2, max: 0.2 });
      pushFx(g, { t: 'text', x: near.x, y: near.y - near.r - 6, txt: '中毒', color: '#7dff9b', life: 0.8, max: 0.8 });
    } else if (sk.id === 'bladeStorm') {
      // 飞刀·飞刀风暴：环身多段
      const _rad = selfRadius(p, sk);
      for (const e of g.enemies.slice()) {
        if (!e || e.hp <= 0) continue;
        if (dist(e, p) > _rad + e.r) continue;
        for (let i = 0; i < sk.hits; i++) { if (e.hp > 0) dealDamage(g, e, dmg * sk.mult, { crit: false, silent: i > 0 }); }
      }
      for (let i = 0; i < 8; i++) pushFx(g, { t: 'dagger', x: p.x, y: p.y, ang: i * 0.785, dist: sk.radius * 0.9, life: 0.26, max: 0.26 });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#a8ffd0', life: 0.34, max: 0.34, r: sk.radius });
    }
    if (g.skillStats && g._dmgN != null && !defer) {
      // 多段技能（defer）的命中数由 swingCaster 在最后一刀汇总，这里不重复计
      const _st = g.skillStats[sk.id];
      if (_st) { _st.hits += g._dmgN; if (g._dmgN === 0) _st.zero++; }
    }
    g._dmgN = null;   // 延后段由 swingCaster 逐刀临时接管，不依赖这里的窗口
    g._curSrc = null;   // 技能归因窗口结束
  }

  function killEnemy(g, e) {
    if (e.dead) return;
    e.dead = true;
    if (g._killBy) { const _k = g._curSkill || '其他'; g._killBy[_k] = (g._killBy[_k]||0) + 1; }
    g.kills++; g.killsTotal++;
    // 碎裂粒子（纯表现，走 fxRng；noFx 时不消耗任何随机数）
    if (!g.noFx) {
      for (let i = 0; i < 8; i++) {
        const a = g.fxRng() * 6.283, sp = 60 + g.fxRng() * 190;
        pushFx(g, { t: 'bit', x: e.x, y: e.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          color: e.color, life: 0.5 + g.fxRng() * 0.25, max: 0.75, r: 2 + g.fxRng() * 2.5, rot: g.fxRng() * 6.283 });
      }
      pushFx(g, { t: 'ring', x: e.x, y: e.y, color: e.color, life: 0.22, max: 0.22, r: e.r * 2.2 });
      pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#e74c3c', life: 0.3, max: 0.3 });
    }
    // 裂体：死亡分裂成 2 只小的（最多两代，否则数量爆炸）
    if (e.ai === 'split' && (e.gen || 0) < 1) {
      const gen = (e.gen || 0) + 1;
      for (let k = 0; k < 1; k++) {
        const a2 = g.rng() * 6.283, off = e.r * 0.8;
        const nhp = Math.max(1, e.maxHp * 0.34);
        g.enemies.push({
          x: e.x + Math.cos(a2) * off, y: e.y + Math.sin(a2) * off,
          homeX: e.x, homeY: e.y, aggro: false, _rush: false, sight: 150,
          wanderT: g.rng() * 2, wanderA: g.rng() * 6.283,
          hp: nhp, maxHp: nhp, atk: e.atk * 0.62,
          kind: e.kind || 'slime', kname: (e.kname || '裂体') + '·分裂',
          speed: e.speed * 1.15, r: e.r * 0.68, color: e.color, xp: e.xp * 0.45,
          cd: 0, flash: 0, dead: false, kx: 0, ky: 0, spawn: 0.12,
          ai: 'split', gen
        });
      }
      pushFx(g, { t: 'text', x: e.x, y: e.y - e.r - 8, txt: '分裂', color: '#7de0a0', life: 0.6, max: 0.6 });
    }
    const i = g.enemies.indexOf(e);
    if (i >= 0) g.enemies.splice(i, 1);
    gainXp(g, e.xp);
    // 传说：迅捷（击杀重置攻击冷却）
    if (hasUnique(g, 'swift')) {
      g.player.atkCd = 0;
      pushFx(g, { t: 'ring', x: g.player.x, y: g.player.y, color: '#7df0d8', life: 0.24, max: 0.24, r: 30 });
    }
    // 传说：贪婪（击杀永久 +0.4% 攻击）
    if (hasUnique(g, 'greed')) {
      g._greedStacks = (g._greedStacks || 0) + 1;
      g.player.atk = Math.round(g.player.atk * 1.004 * 100) / 100;
      if (!g.noFx) {
        for (let i = 0; i < 3; i++) {
          pushFx(g, { t: 'mote', x: e.x + (g.fxRng() - 0.5) * 12, y: e.y + (g.fxRng() - 0.5) * 12,
            tx: g.player.x, ty: g.player.y, color: '#ffd75c', r: 2.2,
            bend: (g.fxRng() - 0.5) * 0.6, life: 0.36 + g.fxRng() * 0.12, max: 0.48 });
        }
        pushFx(g, { t: 'text', x: g.player.x, y: g.player.y - 46, txt: '+0.4%', color: '#ffd75c', life: 0.55, max: 0.55 });
      }
    }
    // 传说：尸爆（死亡爆炸，可连锁 2 层）
    if (hasUnique(g, 'corpseblast')) {
      const bd = e._blastDepth || 0;
      if (bd < 2) {
        const blast = Math.round(e.maxHp * 0.35);
        pushFx(g, { t: 'corpseblast', x: e.x, y: e.y, r: 95, life: 0.4, max: 0.4 });
        pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#ff9040', life: 0.34, max: 0.34, r: 95 });
        for (const e2 of g.enemies.slice()) {
          if (e2 && e2.hp > 0 && e2 !== e && Math.hypot(e2.x - e.x, e2.y - e.y) <= 95) {
            e2._blastDepth = bd + 1;
            dealDamage(g, e2, blast, { src: '传说·尸爆' });
          }
        }
        g.shake = Math.min(2.4, (g.shake || 0) + 0.5);
      }
    }
    // 传说：灵魂收割（击杀叠层）
    if (hasUnique(g, 'soulharvest')) {
      g._souls = Math.min(8, (g._souls || 0) + 1);
      pushFx(g, { t: 'soulGain', x: e.x, y: e.y, tx: g.player.x, ty: g.player.y, life: 0.45, max: 0.45 });
    }
    // 传说：猎杀（击杀标记目标 → 永久 +2% 攻击）
    if (hasUnique(g, 'hunter') && g._hunt === e) {
      g.player.atk = Math.round(g.player.atk * 1.02 * 100) / 100;
      g._hunt = null;
      pushFx(g, { t: 'text', x: e.x, y: e.y - e.r - 10, txt: '猎杀 +2%', color: '#ff6b6b', life: 0.9, max: 0.9 });
    }
    // 掉落：留在原地，要玩家走过去捡（层主必掉 3 件且品质更高）
    if (e.boss) {
      pushFx(g, { t: 'text', x: e.x, y: e.y - e.r - 20, txt: '层主击杀！', color: '#ffd75c', life: 1.4, max: 1.4, crit: true });
    }
    const dropN = 0;   // 肉鸽模式：装备改为每层三选一，不再随机掉落
    for (let di = 0; di < dropN; di++) {
      const fr = e.boss ? (g.rng() < 0.35 ? 3 : 2) : null;
      const it = makeItem(g.rng, e.boss ? g.depth + 2 : g.depth, null, fr, biasMechFor(g));
      if (g.drops.length >= TUNE.maxDrops) g.drops.shift();
      const ox = e.boss ? (g.rng() - 0.5) * 46 : 0, oy = e.boss ? (g.rng() - 0.5) * 46 : 0;
      g.drops.push({ x: e.x + ox, y: e.y + oy, item: it, life: TUNE.dropLife, bob: g.rng() * 6.28 });
      pushFx(g, { t: 'text', x: e.x + ox, y: e.y - e.r - 6 + oy, txt: it.base, color: it.color, life: 1.0, max: 1.0 });
    }
    // 套装：血族 4 件击杀回血
    if (g._setLifesteal) {
      healPlayer(g, g.player.maxHp * g._setLifesteal, '套装·血族');
    }
    // 传说：嗜血（击杀回血）/ 迅捷（击杀后攻速暴涨）
    if (hasUnique(g, 'bloodthirst')) {
      healPlayer(g, g.player.maxHp * 0.03, '传说·嗜血');
      if (!g.noFx) {
        for (let i = 0; i < 4; i++) {
          pushFx(g, { t: 'mote', x: e.x + (g.fxRng() - 0.5) * 14, y: e.y + (g.fxRng() - 0.5) * 14,
            tx: g.player.x, ty: g.player.y, color: '#ff4d4d', r: 2.6,
            bend: (g.fxRng() - 0.5) * 0.55, life: 0.4 + g.fxRng() * 0.16, max: 0.56 });
        }
        pushFx(g, { t: 'ring', x: g.player.x, y: g.player.y, color: '#ff6b6b', life: 0.3, max: 0.3, r: 26 });
      }
    }
    if (hasUnique(g, 'swift')) g.swiftT = 1.5;

    // onKill 机制
    triggerMechs(g, 'onKill', e, g.player.atk);
    // 层主倒下 → 自动进入下一层
    if (e.boss) { g.bossActive = false; nextStage(g); }
  }

  /* 触发所有匹配的机制 */
  // 触发条件决定机制表现：高频触发单次弱、低频触发单次强
  const TRIG_MOD = {
    onHit:  1.15,   // 每次攻击都触发，单次低
    onCrit: 1.30,   // 依赖暴击率，中等
    onKill: 1.05,   // 清怪时大量触发（滚雪球型，不应低于基准）
    onHurt: 1.85,   // 挨打才触发，单次高
    onTick: 1.80    // 每 3 秒才触发一次，按频率补偿
  };
  // 同类机制互相稀释：堆同类型收益递减
  const MECH_CLASS = {
    split: 'aoe', explode: 'aoe', whirl: 'aoe',
    pierce: 'single', chain: 'single',
    summon: 'pet', mine: 'pet',
    lifesteal: 'sustain', shield: 'sustain', regen: 'sustain', thorns: 'sustain', guard: 'sustain',
    combo: 'haste'
  };
  // 跨流派冲突：清场 vs 单体、召唤物 vs 续航，抢同一份输出/资源
  const MECH_CONFLICT = {
    aoe: ['single'],
    single: ['aoe'],
    pet: ['sustain'],
    sustain: ['pet']
  };
  const CLASS_NAME = { aoe: '清场', single: '单体', pet: '召唤', sustain: '续航', haste: '疾攻' };

  // 与对立流派的机制同装时，每个对立件削弱 12%（最多 -36%）
  function mechConflictPenalty(g, mech) {
    const cls = MECH_CLASS[mech];
    const foes = MECH_CONFLICT[cls];
    if (!foes || !foes.length) return 1;
    let n = 0;
    const lv = g.mechLv || {};
    for (const k in lv) { if (lv[k] > 0 && foes.includes(MECH_CLASS[k])) n++; }
    return n <= 0 ? 1 : Math.max(0.64, 1 - n * 0.12);
  }

  function mechClassPenalty(g, mech) {
    const cls = MECH_CLASS[mech];
    if (!cls) return 1;
    let n = 0;
    const lv = g.mechLv || {};
    for (const k in lv) { if (lv[k] > 0 && MECH_CLASS[k] === cls) n++; }
    // 第 2 个起每个 -18%，最多 -45%
    return n <= 1 ? 1 : Math.max(0.55, 1 - (n - 1) * 0.18);
  }

  function triggerMechs(g, trigger, target, baseDmg, crit) {
    const lv = g.mechLv || {};
    for (const key in lv) {
      const n = lv[key] || 0;
      if (n <= 0) continue;
      const M = MECHANICS[key];
      if (!M) continue;
      if ((MECH_TRIGGER[key] || 'onHit') !== trigger) continue;
      const fn = EXEC[key];
      if (!fn) continue;
      const bond = bondMult(g, key);
      const lvMult = 1 + (n - 1) * 0.28;
      const tm = TRIG_MOD[trigger] || 1;
      const cp = mechClassPenalty(g, key) * mechConflictPenalty(g, key);
      // 测试用：机制触发次数 + 伤害来源标记（仅在 g._mechBy / g._dmgBy 存在时生效）
      if (g._mechBy) g._mechBy[key] = (g._mechBy[key] || 0) + 1;
      const _prevSrc = g._curSrc;
      g._curSrc = '机制·' + ((MECHANICS[key] || {}).name || key);
      try {
        fn(g, { target, dmg: baseDmg * tm * cp, power: lvMult * bond * cp * (1 + (g.up.mechBoost || 0) * 0.12), crit: !!crit, bonus: 0 });
      } finally { g._curSrc = _prevSrc; }
    }
  }

  /* 投射物外观：按武器 img 区分，让每把远程武器打出来不一样 */
  const PROJ_STYLE = {
    w12: { c: '#7ef0a8', c2: '#e8ffe8', shape: 'orb',    size: 1.0  },  // 木制法杖·自然
    w13: { c: '#cfd8a8', c2: '#f6fae6', shape: 'orb',    size: 0.85 },  // 骨质短杖·腐蚀
    w23: { c: '#8ec8ff', c2: '#eaf6ff', shape: 'crystal',size: 1.15 },  // 水晶法杖·奥术
    w14: { c: '#d8b070', c2: '#fff2d6', shape: 'arrow',  size: 1.0  },  // 长弓·木箭
    w15: { c: '#b8c2d4', c2: '#f2f7ff', shape: 'arrow',  size: 0.85 },  // 十字弩·弩矢
    w16: { c: '#ffa040', c2: '#fff0c0', shape: 'bullet', size: 1.1  },  // 燧发火枪·火弹
    w17: { c: '#c8d8f0', c2: '#ffffff', shape: 'dagger', size: 1.0  }   // 投掷飞刀·旋刃
  };
  // 无头模拟时可关闭特效：提前返回，不消耗 fxRng，也不影响模拟随机序列与数值
  function pushFx(g, o) {
    if (g && g.noFx) return;
    // 防御：坐标不是有限数的特效一律丢弃，避免渲染层 createLinearGradient 抛错导致主循环中断（卡死）
    if (o && ((o.x !== undefined && !isFinite(o.x)) || (o.y !== undefined && !isFinite(o.y)))) { try { console.warn('DROP_NAN_FX', o.t, o.color); } catch (e) {} return; }
    if (o.t === 'bolt' && !o.ps) {
      const w = g.gear && g.gear.weapon;
      if (w && PROJ_STYLE[w.img]) o.ps = PROJ_STYLE[w.img];
    }
    if (o.makeSegs) { o.segs = o.makeSegs(); o.makeSegs = null; }
    g.fx.push(o);
  }

  function addLog(g, t) { g.log.push(t); if (g.log.length > 30) g.log.shift(); }

  function gainXp(g, n) {
    g.xp += Math.round(n * (g.up.xpMult || 1) * ((g.perkFx && g.perkFx.xpMul) || 1));
    while (g.xp >= g.xpNeed) {
      g.xp -= g.xpNeed; g.level++;
      g.xpNeed = Math.round(g.xpNeed * TUNE.xpNeedGrow);
      // 升级不再提供任何选项，成长完全依赖装备掉落
    }
  }

  /* ============================================================
     升级系统已移除：等级仅作进度显示，成长完全依赖装备
     ============================================================ */
  function applyUpgrade() { return false; }   // 兼容旧调用，不再有任何升级选项

  /* ============================================================
     开局
     ============================================================ */
  function newGame(seed) {
    const g = {
      seed: seed >>> 0, rng: mulberry32(seed >>> 0), fxRng: mulberry32(((seed >>> 0) ^ 0x9E3779B9) >>> 0),
      time: 0, depth: 1, kills: 0, killsNeed: 24,
      level: 1, xp: 0, xpNeed: 8, gold: 0, killsTotal: 0,
      gear: { weapon: null, armor: null, ring: null, boots: null },
      pool: { weapon: [], armor: [], ring: [], boots: [] },
      up: { atk: 0, hp: 0, crit: 0, critdmg: 0, aspeed: 0, speed: 0, range: 0, comboMax: 0, shieldBonus: 0, mechBonus: {}, atkMult: 1, hpMult: 1, master: null, sweep: false, whirl: false },
      player: {
        face: -Math.PI / 2, x: 0, y: 0, hp: 100, maxHp: 100, atk: 6, crit: 5, critdmg: 150, speed: 118,
        atkInterval: 0.62, atkCd: 0, range: 78, r: 14, flash: 0, atkAnim: 0 },
      res: { combo: 0, comboMax: 0, shield: 0, shieldMax: 0, shieldMaxBase: 0, guardBank: 0 },
      syn: new Set(), awake: null, shake: 0, hitstop: 0, flash: 0, stageTime: 0, enrage: 0,
      input: { dx: 0, dy: 0, active: false }, swiftT: 0, guardUsed: false,
      enemies: [], drops: [], mines: [], summons: [], fx: [], eproj: [], sched: [],
      spawnTimer: 0.4, tickTimer: 0,
      paused: false, stageReady: false, pendingUpgrade: null, bossActive: false, noFx: false, pendingChoices: 0, pendMode: null,
      choices: null, choosing: false,
      over: false, win: false, _greedStacks: 0, nextRoute: null, routeMod: null, choiceBonus: 0, mut: new Set(),
      bonds: [], mechCounts: {}, mechLv: {}, log: [],   // mechLv：机制层级（1~5），特效独立成长，不再附在装备上
      perk: null, perkFx: null, perkPending: true, perkChoices: null
    };
    // 开局武器：每局从 8 种基础武器里随机一把（普通品质、无词条），
    // 攻击流派/技能组随武器而定——开局打法不再固定
    {
      const wpool = BASES.filter(b => b.slot === 'weapon');
      const wb = wpool[Math.floor(g.rng() * wpool.length)];
      g.gear.weapon = {
        slot: 'weapon', base: wb.name, icon: wb.icon, img: wb.img || null, fx: wb.fx || null, tag: wb.tag || null,
        rarity: 0, name: wb.name, rname: RARITY[0].name, color: RARITY[0].color,
        mech: null, trigger: 'onHit', form: null, weapon: weaponBuildOf(wb), wmod: null, mods: [],
        unique: null, uname: null, setId: null, setName: null, curse: null, power: 1
      };
    }
    recalc(g);
    g.player.hp = g.player.maxHp;
    // 开局先选特性（三选一），选完再进入首个装备三选一
    const pool = PERKS.slice();
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(g.rng() * (i + 1)); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
    g.perkChoices = pool.slice(0, 3).map(x => x.id);
    g.choosing = true;
    g.paused = true;
    return g;
  }

  /* ============================================================
     刷怪
     ============================================================ */
  // 档位对应的深度上限：1档10层 / 2档20层 / 3档30层，超过则敌人陡增
  const TIER_CAP = [3, 10, 20, 30];
  /* 档位墙：原为 8 次方，越墙瞬间血量 ×3 万 / 攻击 ×22，
     玩家要么被秒、要么打不完怪（层内超时），两头都不是难度。
     改为低次幂 + 硬上限，后期表现为"慢"而不是"不可能"。 */
  function tierWall(g) {
    const cap = TIER_CAP[Math.max(g.buildTier || 0, g.maxTier || 0)] || 3;
    if (g.depth <= cap) return 1;
    return Math.min(Math.pow(g.depth / cap, TUNE.wallPow), TUNE.wallCap);
  }

  /* 压力斜坡：0 → 1，第 pressFrom 层开始才叠加，避免新手期就被压制 */
  function pressureOf(g) {
    const f = TUNE.pressFrom;
    return Math.max(0, Math.min(1, (g.depth - f) / (TUNE.maxDepth - f)));
  }

  /* 深度缩放：普通怪与层主共用一份，避免两处公式漂移 */
  function depthScale(g, d, wall) {
    const late = Math.max(0, d - 16) * TUNE.lateGrow;   // 后期陡增
    const rm = g.routeMod;
    const early = d <= 3 ? 0.7 + 0.1 * (d - 1) : 1;   // 新手保护：前 3 层 70%/80%/90%
    const hpS = Math.pow(1 + TUNE.enemyHpGrow + late, d - 1) * wall * (rm ? rm.hp : 1) * early * ((g.perkFx && g.perkFx.enemyHpMul) || 1);
    const atkS = Math.pow(1 + TUNE.enemyAtkGrow + late * TUNE.atkLate, d - 1) * Math.pow(wall, TUNE.wallAtkPow) * (rm ? rm.atk : 1) * early;
    return { hpS, atkS };
  }

  function spawnAt(g, k, ang, dd) {
    const d = g.depth;
    const wall = tierWall(g);
    const { hpS, atkS } = depthScale(g, d, wall);
    const p = g.player;
    const ex = p.x + Math.cos(ang) * dd, ey = p.y + Math.sin(ang) * dd;
    g.enemies.push({
      x: ex, y: ey, homeX: ex, homeY: ey, aggro: false, _rush: false, sight: 145 + g.rng() * 45,
      wanderT: g.rng() * 2, wanderA: g.rng() * Math.PI * 2,
      hp: k.hp * hpS, maxHp: k.hp * hpS, atk: k.atk * atkS,
      kind: k.id, kname: k.name,
      speed: k.speed * (1 + Math.min(TUNE.speedGrowCap, pressureOf(g) * 30 * TUNE.speedGrow)),
      r: k.r, color: k.color, xp: k.xp, cd: 0, flash: 0, dead: false,
      kx: 0, ky: 0, spawn: 0.5,
      ai: k.ai || null, blast: k.blast || 0, shootR: k.shootR || 0, keep: k.keep || 0,
      gen: 0
    });

  }

  function spawnEnemy(g) {
    const d = g.depth;
    const maxIdx = Math.min(4, Math.floor(d / 3));
    const k = EKINDS[Math.floor(g.rng() * (maxIdx + 1))];
    spawnAt(g, k, g.rng() * Math.PI * 2, 190 + g.rng() * 150);
  }

  /* 成群刷新：从一个方向涌来一簇 */
  /* ---- 视野：怪物必须在屏幕外生成 ---- */
  function viewOf(g) {
    const v = g.view;
    if (v && v.hw > 0) return v;
    return { hw: 308, up: 619, down: 535 };   // 480x900 + ZOOM0.78 的默认值
  }
  // 敌人是否在玩家视野内（含余量）：所有"范围外伤害"都只作用于视野内目标
  function inViewOf(g, e, pad) {
    const v = viewOf(g), p = g.player, pd = pad || 60;
    if (!e) return false;
    const dx = Math.abs(e.x - p.x), dy = e.y - p.y;
    return dx < v.hw + pd && dy < v.down + pd && dy > -(v.up + pd);
  }
  // 沿角度 ang 刚好离开视野的最小距离
  function offscreenDist(g, ang, extra) {
    const v = viewOf(g);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    let t = Infinity;
    if (Math.abs(ca) > 1e-3) t = Math.min(t, v.hw / Math.abs(ca));
    if (sa > 1e-3) t = Math.min(t, v.down / sa);
    else if (sa < -1e-3) t = Math.min(t, v.up / -sa);
    if (!isFinite(t)) t = Math.max(v.hw, v.up);
    return t + (extra || 0);
  }

  function spawnWave(g) {
    const d = g.depth;
    const maxIdx = Math.min(4, Math.floor(d / 3));   // 普通池固定前 5 种，行为怪单独通道
    const n = Math.min(TUNE.waveMax, Math.round(TUNE.wave0 + d * TUNE.waveSlope + (g.rng() < 0.5 ? 1 : 0)));
    // 只在左右两侧屏幕外生成：上下方向视野高 535，绕过去太远，横向最近
    const side = g.rng() < 0.5 ? 0 : Math.PI;
    const baseAng = side + (g.rng() - 0.5) * 1.0;
    // 前几层全是虫群，后面混编
    const swarmChance = d <= 2 ? 0.85 : (d <= 6 ? 0.5 : 0.3);
    const allSwarm = g.rng() < swarmChance;
    for (let i = 0; i < n; i++) {
      let k;
      if (allSwarm) k = EKINDS[0];
      else {
        // 行为怪按深度解锁：4 层自爆虫、7 层暗箭手、10 层裂体
        const pool = EKINDS.slice(0, maxIdx + 1);
        const beh = [];
        if (d >= 4) beh.push(EKINDS.find(x => x.id === 'bomber'));
        if (d >= 7) beh.push(EKINDS.find(x => x.id === 'archer'));
        if (d >= 10) beh.push(EKINDS.find(x => x.id === 'slime'));
        const behChance = Math.min(TUNE.behCap, 0.04 + (d - 4) * TUNE.behGrow * (0.4 + pressureOf(g)));
        if (beh.length && g.rng() < behChance) k = beh[Math.floor(g.rng() * beh.length)];
        else k = pool[Math.floor(g.rng() * pool.length)];
      }
      const ang = baseAng + (g.rng() - 0.5) * 0.5;
      const dd = offscreenDist(g, ang, 14 + g.rng() * 34);   // 始终在视野外生成，玩家看不到凭空出现
      spawnAt(g, k, ang, dd);
    }
  }

  /* ---- 层主 Boss ---- */
  const BOSS_HP_BASE = 42;   // 参照石魔基础血量
  function spawnBoss(g) {
    const d = g.depth;
    const wall = tierWall(g);
    const { hpS, atkS } = depthScale(g, d, wall);
    const p = g.player;
    const ang = g.rng() * Math.PI * 2, dd = offscreenDist(g, ang, 30);
    const rawHp = BOSS_HP_BASE * 2.2 * hpS;
    // 按实际 DPS 封顶（考虑暴击期望和攻速），保证 75 秒内可击杀
    const critAvg = 1 + (p.crit / 100) * (p.critdmg / 100 - 1);
    const dps = p.atk * critAvg / Math.max(0.1, p.atkInterval);
    const cap = dps * 38;
    // 旧版在越墙后取消封顶，层主血量直接冲到玩家 DPS 的百万倍 → 只能靠超时判负
    const hp = Math.min(rawHp, Math.max(cap, p.atk * 30));
    g.enemies.push({
      x: p.x + Math.cos(ang) * dd, y: p.y + Math.sin(ang) * dd,
      hp, maxHp: hp, atk: 6 * atkS, speed: 36, r: 30,
      kind: 'boss', kname: '层主',
      color: '#b03030', xp: 18, cd: 0, flash: 0, dead: false,
      kx: 0, ky: 0, spawn: 0.5, boss: true, name: '层主'
    });
    g.bossActive = true;
    addLog(g, `⚠ 深度 ${d} 层主出现`);
  }

  /* ============================================================
     主循环 step
     ============================================================ */
  function step(g, dt) {
    if (g.over || g.paused) return;
    const p = g.player;
    // 顿帧：大招命中瞬间把时间放慢，打击感来源（模拟模式跳过，保证数值不变）
    if (g.hitstop > 0 && !g.noFx) {
      g.hitstop -= dt;
      dt *= 0.16;
    }
    g.time += dt;

    /* --- 排程到出手帧的多段命中（技能的每一刀在自己的那帧结算，顿帧时一起放慢） --- */
    if (g.sched && g.sched.length) {
      for (let i = 0; i < g.sched.length; ) {
        const s = g.sched[i];
        if (s.at > g.time) { i++; continue; }
        g.sched.splice(i, 1);
        s.fn();
      }
    }

    /* --- 刷怪 --- */
    g.spawnTimer -= dt;
    const cap = Math.round(TUNE.capBase0 + g.depth * TUNE.capGrow);   // 同屏上限由清场能力决定，不随层数失控
    if (g.spawnTimer <= 0 && g.enemies.length < cap && !g.bossActive) {
      g.spawnTimer = Math.max(TUNE.spawnGapMin, TUNE.spawnGap0 - g.depth * TUNE.spawnGapSlope);
      spawnWave(g);
    }

    /* --- 再生机制：每秒回血 --- */
    if (g.res.regenPct > 0 && p.hp > 0) {
      const sinceHit = g.time - (g.res.lastHitT || -99);
      if (g.awake === 'regen' || sinceHit >= 0.6) {
        healPlayer(g, p.maxHp * g.res.regenPct * dt, '机制·再生');
      }
    }

    /* --- 每 3 秒触发 onTick --- */
    g.tickTimer += dt;
    if (g.tickTimer >= 3) {
      g.tickTimer -= 3;
      const near = nearestEnemy(g);
      if (near) {
        // 只有装备了「每 3 秒触发」类机制（地雷/召唤）时才显示这个提示环，否则纯属噪音
        let hasTick = false;
        for (const key in (g.mechLv || {})) if ((g.mechLv[key] || 0) > 0 && (MECH_TRIGGER[key] || 'onHit') === 'onTick') { hasTick = true; break; }
        if (hasTick) pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#9ac0ff', life: 0.32, max: 0.32, r: 36 });
        triggerMechs(g, 'onTick', near, p.atk, false);
      }
    }

    /* --- 掉落物寿命 + 拾取 --- */
    for (let i = g.drops.length - 1; i >= 0; i--) {
      const d = g.drops[i];
      d.life -= dt;
      if (d.life <= 0) { g.drops.splice(i, 1); continue; }
      if (dist(d, p) < 30) { pickupDrop(g, i); }
    }

    /* --- 移动：最近敌人 / 掉落物 --- */
    const near = nearestEnemyInView(g);
    let drop = null, ddist = 1e9;
    for (const d of g.drops) { const t = dist(d, p); if (t < ddist) { ddist = t; drop = d; } }
    let target = near, goDrop = false;
    if (drop) {
      const nd = near ? dist(near, p) : 1e9;
      // 掉落物比敌人近 50 以上，或没敌人 → 先去捡
      if (ddist < nd - 50 || !near) { target = drop; goDrop = true; }
    }
    // 敌人在攻击范围内时，优先打（不跑去捡）
    if (near && dist(near, p) <= p.range) { target = near; goDrop = false; }
    if (p.wraithT > 0) p.wraithT = Math.max(0, p.wraithT - dt);
    const pSpd = p.speed * (p.wraithT > 0 ? 1.45 : 1);
    const inp = g.input;
    if (inp && inp.active && (inp.dx || inp.dy)) {
      // 手动摇杆：完全由玩家控制走位
      const m = Math.hypot(inp.dx, inp.dy) || 1;
      p.x += (inp.dx / m) * pSpd * dt;
      p.y += (inp.dy / m) * pSpd * dt;
      p.face = Math.atan2(inp.dy, inp.dx);
    } else if (target) {
      // 自动走向目标（怪或掉落物），手动摇杆可随时接管
      const d = dist(target, p);
      const stop = goDrop ? 8 : Math.min(88, p.range * 0.85);
      if (d > stop) {
        p.x += (target.x - p.x) / d * pSpd * dt;
        p.y += (target.y - p.y) / d * pSpd * dt;
      }
    } else {
      // 视野内没有目标：主动朝最近的怪（可能在视野外）走过去找怪，
      // 而不是原地绕圈——配合「怪物守株待兔」让战斗能持续、技能正常释放
      const hunt = nearestEnemy(g);
      if (hunt) {
        const hd = dist(hunt, p);
        const stopH = Math.min(88, p.range * 0.85);
        if (hd > stopH) {
          p.x += (hunt.x - p.x) / hd * pSpd * dt;
          p.y += (hunt.y - p.y) / hd * pSpd * dt;
        }
      } else {
        p.x += Math.cos(g.time * 0.7) * p.speed * 0.5 * dt;
        p.y += Math.sin(g.time * 0.9) * p.speed * 0.5 * dt;
      }
    }

    /* --- 移动状态：走位时渲染层把姿态混合到「行走持武器」，站定则保持攻击收招架势 --- */
    {
      const mvDx = p.x - (p._px === undefined ? p.x : p._px);
      const mvDy = p.y - (p._py === undefined ? p.y : p._py);
      p._px = p.x; p._py = p.y;
      const mv2 = mvDx * mvDx + mvDy * mvDy;
      // 阈值放宽到单帧 0.8px，避免攻击时的微小位移把状态抖成移动
      p.moving = mv2 > 0.64;
      const tgt = p.moving ? 1 : 0;
      p.walkBlend = (p.walkBlend || 0) + (tgt - (p.walkBlend || 0)) * Math.min(1, dt * 9);
      if (p.walkBlend < 0.004) p.walkBlend = 0;
      if (p.walkBlend > 0.996) p.walkBlend = 1;
    }

    /* --- 传说：雷霆步（移动放电） --- */
    if (hasUnique(g, 'thunderstep')) {
      g._tsCd = (g._tsCd || 0) - dt;
      if (g._tsX === undefined) { g._tsX = p.x; g._tsY = p.y; }
      if (g._tsCd <= 0) {
        const moved = Math.hypot(p.x - g._tsX, p.y - g._tsY);
        if (moved > 5) {
          g._tsCd = 0.45;
          pushFx(g, { t: 'lightning', x: g._tsX, y: g._tsY, x2: p.x, y2: p.y, life: 0.2, max: 0.2 });
          for (const e of g.enemies.slice()) {
            if (e && e.hp > 0 && Math.hypot(e.x - p.x, e.y - p.y) < 58) {
              dealDamage(g, e, p.atk * 0.35, { src: '传说·雷霆步' });
            }
          }
          pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#ffe680', life: 0.22, max: 0.22, r: 58 });
        }
        g._tsX = p.x; g._tsY = p.y;
      }
    }
    /* --- 传说：陨星（定时天降陨石） --- */
    if (hasUnique(g, 'meteorlord')) {
      g._mlCd = (g._mlCd === undefined ? 4 : g._mlCd) - dt;
      if (g._mlCd <= 0 && g.enemies.length) {
        let tgt = null, td2 = 1e9;
        for (const e of g.enemies) {
          if (!e || e.hp <= 0 || !inViewOf(g, e)) continue;
          const d2 = dist(e, p); if (d2 < td2) { td2 = d2; tgt = e; }
        }
        if (tgt) {
          g._mlCd = 5;
          const R = 130;
          pushFx(g, { t: 'meteorFall', x: tgt.x, y: tgt.y, r: 26, life: 0.5, max: 0.5 });
          pushFx(g, { t: 'meteor', x: tgt.x, y: tgt.y, r: R, life: 0.45, max: 0.45, big: true });
          for (const e of g.enemies.slice()) {
            if (e && e.hp > 0 && Math.hypot(e.x - tgt.x, e.y - tgt.y) <= R + e.r) {
              dealDamage(g, e, p.atk * 2.0, { src: '传说·陨星' });
            }
          }
          g.shake = Math.min(3.2, (g.shake || 0) + 1.9);
        } else g._mlCd = 1;
      }
    }

    /* --- 传说：共鸣（3 秒不放技能清零） --- */
    if (hasUnique(g, 'resonance') && (g._resLayers || 0) > 0) {
      g._resT = (g._resT || 0) - dt;
      if (g._resT <= 0) g._resLayers = 0;
    }
    /* --- 传说：时停（定时冻结全场） --- */
    if (hasUnique(g, 'timestop')) {
      g._ts2Cd = (g._ts2Cd === undefined ? 11 : g._ts2Cd) - dt;
      if (g._ts2Cd <= 0) {
        g._ts2Cd = 14; g.freezeT = 1.5;
        pushFx(g, { t: 'timewave', x: p.x, y: p.y, r: 430, life: 0.62, max: 0.62 });
        pushFx(g, { t: 'text', x: p.x, y: p.y - 54, txt: '时停', color: '#8fd8ff', life: 1.0, max: 1.0, big: true });
        g.shake = Math.min(3, (g.shake || 0) + 0.8);
      }
    }
    if (g.freezeT > 0) g.freezeT = Math.max(0, g.freezeT - dt);
    /* --- 传说：裂空（定时撕开裂隙） --- */
    if (hasUnique(g, 'rift')) {
      g._riftCd = (g._riftCd === undefined ? 5 : g._riftCd) - dt;
      if (g._riftCd <= 0 && g.enemies.length) {
        let best = null, bestN = 0;
        for (const e of g.enemies) {
          if (!e || e.hp <= 0 || !inViewOf(g, e)) continue;
          let n = 0;
          for (const e2 of g.enemies) if (e2 && e2.hp > 0 && Math.hypot(e2.x - e.x, e2.y - e.y) <= 90) n++;
          if (n > bestN) { bestN = n; best = e; }
        }
        if (best) {
          g._riftCd = 9;
          g._rifts = g._rifts || [];
          g._rifts.push({ x: best.x, y: best.y, t: 3, tick: 0 });
        } else g._riftCd = 1;
      }
      if (g._rifts && g._rifts.length) {
        for (let i = g._rifts.length - 1; i >= 0; i--) {
          const rf = g._rifts[i];
          rf.t -= dt;
          if (rf.t <= 0) { g._rifts.splice(i, 1); continue; }
          rf.tick -= dt;
          const dmgOn = rf.tick <= 0;
          if (dmgOn) rf.tick = 0.5;
          for (const e of g.enemies.slice()) {
            if (!e || e.hp <= 0) continue;
            const dx = rf.x - e.x, dy = rf.y - e.y, dd = Math.hypot(dx, dy) || 1;
            if (dd <= 110) {
              e.x += dx / dd * 46 * dt; e.y += dy / dd * 46 * dt;
              if (dmgOn) dealDamage(g, e, p.atk * 0.8, { src: '裂隙' });
            }
          }
          pushFx(g, { t: 'rift', x: rf.x, y: rf.y, rot: rf.t * 2.4, r: 62, life: 0.14, max: 0.14 });
        }
      }
    }

    /* --- 攻击 --- */
    p.atkAnim = Math.max(0, p.atkAnim - dt);
    tickAnim(p, dt);
    p.atkCd -= dt;
    // 朝向：有摇杆输入时已设置，否则朝最近敌人
    if (near && !(g.input && g.input.active && (g.input.dx || g.input.dy))) {
      p.face = Math.atan2(near.y - p.y, near.x - p.x);
    }
    // 目标在普攻射程外、但位移技能够得着：主动突进拉近（普攻够不到时才用，避免刷技能）
    if (near && dist(near, p) > p.range) {
      const sks0 = weaponSkills(g);
      if (sks0 && sks0.some(sk0 => (sk0.rmul || 1) >= 1.8 && (g.time >= ((p.skCd || {})[sk0.id] || 0))
          && dist(near, p) <= p.range * (sk0.rmul || 1) + near.r)) {
        if (g._skStat) g._skSite = '追击';
        applyWeaponSkill(g, p, near, p.atk * (p.weaponMult || 1), false, sks0);
        if (g._skStat) g._skSite = null;
      }
    }
    if (near && dist(near, p) <= p.range && p.atkCd <= 0) {
      p.atkCd = p.atkInterval;
      const isCrit = g.rng() * 100 < p.crit;
      let dmg = p.atk * (p.weaponMult || 1) * (isCrit ? p.critdmg / 100 : 1);
      // 传说：灵魂收割 / 共鸣（攻击倍率）
      if (hasUnique(g, 'soulharvest')) dmg *= 1 + (g._souls || 0) * 0.06;
      if (hasUnique(g, 'resonance')) dmg *= 1 + (g._resLayers || 0) * 0.10;
      // 传说：献祭（烧血换伤害）
      if (hasUnique(g, 'sacrifice') && p.hp > p.maxHp * 0.25) {
        p.hp -= p.maxHp * 0.04;
        dmg *= 1.6;
        pushFx(g, { t: 'sacrifice', x: p.x, y: p.y, life: 0.42, max: 0.42 });
      }
      // 传说：猎杀（维持标记）
      if (hasUnique(g, 'hunter')) {
        if (!g._hunt || g._hunt.hp <= 0 || g.enemies.indexOf(g._hunt) < 0) {
          g._hunt = near;
          if (near) pushFx(g, { t: 'crosshair', x: near.x, y: near.y, r: near.r, life: 0.55, max: 0.55 });
        }
      }
      // 普攻连招：动作按武器外观区分（枪矛突刺 / 双刀快刺 / 重武器劈砸 / 剑类挥砍）
      p.atkV = ((p.atkV || 0) + 1) % 3;
      const av = p.atkV;
      playAction(g, p, atkAction(g, av));
      // ---- 武器流派：决定攻击形态 ----
      const W = g.weapon || 'slash';
      const targets = [];
      if (W === 'whirl') {
        const wR = p.range * ((g.wmods && g.wmods.has('whirlWide')) ? 1.45 : 1) * (1 + (g.mods.aoe || 0) / 200) * (1 + (g.mods.projectiles || 0) * 0.10);
        for (const e of g.enemies) if (e && e.hp > 0 && dist(e, p) <= wR + e.r * 0.5) {
          targets.push({ e, mult: 1 });
          if (g.wmods && g.wmods.has('whirlBleed')) { e.poisonT = Math.max(e.poisonT || 0, 2.5); e.poisonDmg = Math.max(e.poisonDmg || 0, dmg * 0.18); e.poisonTick = 0.5; }
        }
        pushFx(g, { t: 'whirl', x: p.x, y: p.y, r: wR, life: 0.24, max: 0.24 });
      } else if (W === 'meteor') {
        const spots = [{ x: near.x, y: near.y }];
        const extraSpots = (g.mods.projectiles || 0) + ((g.wmods && g.wmods.has('meteorExtra')) ? 1 : 0);
        for (let i = 0; i < extraSpots; i++) {
          spots.push({ x: near.x + (g.rng() - 0.5) * 180, y: near.y + (g.rng() - 0.5) * 180 });
        }
        const mR = 80 * (1 + (g.mods.aoe || 0) / 100);
        for (const sp of spots) {
          pushFx(g, { t: 'meteor', x: sp.x, y: sp.y, r: mR, life: 0.38, max: 0.38, big: isCrit });
          for (const e of g.enemies) {
            if (!e || e.hp <= 0) continue;
            if (Math.hypot(e.x - sp.x, e.y - sp.y) <= mR + 2) {
              targets.push({ e, mult: 1 });
              if (g.wmods && g.wmods.has('meteorStun')) e.stun = Math.max(e.stun || 0, 0.7);
              if (g.wmods && g.wmods.has('meteorAsh')) { e.poisonT = Math.max(e.poisonT || 0, 3); e.poisonDmg = Math.max(e.poisonDmg || 0, dmg * 0.22); e.poisonTick = 0.5; }
            }
          }
        }
      } else if (W === 'swordRain') {
        const nSword = 3 + (g.mods.projectiles || 0);
        const sR = 46 * (1 + (g.mods.aoe || 0) / 150);
        for (let k = 0; k < nSword; k++) {
          const ox = near.x + (g.rng() - 0.5) * 140, oy = near.y + (g.rng() - 0.5) * 140;
          pushFx(g, { t: 'swordRain', x: ox, y: oy, r: sR, life: 0.32, max: 0.32 });
          for (const e of g.enemies) if (e && e.hp > 0 && Math.hypot(e.x - ox, e.y - oy) <= sR + 2) targets.push({ e, mult: 1 });
        }
      } else if (W === 'dagger') {
        const fx = Math.cos(p.face), fy = Math.sin(p.face);
        const nDag = 1 + (g.mods.projectiles || 0);
        const spread = 0.20;
        for (let d = 0; d < nDag; d++) {
          const ang = p.face + (d - (nDag - 1) / 2) * spread;
          const dfx = Math.cos(ang), dfy = Math.sin(ang);
          for (const e of g.enemies) {
            if (!e || e.hp <= 0) continue;
            const dx = e.x - p.x, dy = e.y - p.y;
            const proj = dx * dfx + dy * dfy;
            if (proj < 0 || proj > p.range + e.r) continue;
            if (Math.abs(-dx * dfy + dy * dfx) <= 40 * (1 + (g.mods.aoe || 0) / 120) + e.r * 0.4) {
              if (!targets.some(t => t.e === e)) targets.push({ e, mult: 1 });
            }
          }
          pushFx(g, { t: 'dagger', x: p.x, y: p.y, ang, dist: p.range, life: 0.2, max: 0.2 });
        }
      } else if (W === 'lightning') {
        const maxJump = 4 + (g.mods.chain || 0) + (g.mods.projectiles || 0) + ((g.wmods && g.wmods.has('lightningJump')) ? 2 : 0);
        const decay = (g.wmods && g.wmods.has('lightningNoDecay')) ? 1 : 0.88;
        let cur = near, hit = new Set();
        for (let k = 0; k < maxJump && cur; k++) {
          if (hit.has(cur)) break;
          hit.add(cur);
          targets.push({ e: cur, mult: k === 0 ? 1 : decay });
          let best = null, bd = 230;
          for (const e of g.enemies) {
            if (!e || e.hp <= 0 || hit.has(e)) continue;
            const d2 = Math.hypot(e.x - cur.x, e.y - cur.y);
            if (d2 < bd) { bd = d2; best = e; }
          }
          pushFx(g, { t: 'lightning', x: cur.x, y: cur.y, x2: (best || cur).x, y2: (best || cur).y, life: 0.2, max: 0.2 });
          cur = best;
        }
      } else {
        // slash：近身扇形。判定角度跟刀光视觉走（各武器刀光宽窄不同），不再一刀切 ±120°
        const FRONT = 1.05 + (g.mods.aoe || 0) * 0.006;
        const wfx = (g.gear && g.gear.weapon && g.gear.weapon.fx) || 'thrust';
        const ARC_LIMIT = ({ thrust: 1.15, heavy: 2.0, twin: 0.80, pierce: 0.95 }[wfx] || 1.15) + (g.mods.aoe || 0) * 0.004;
        for (const e of g.enemies) {
          if (!e || e.hp <= 0) continue;
          if (dist(e, p) > p.range + e.r * 0.35) continue;
          let da = Math.abs(Math.atan2(e.y - p.y, e.x - p.x) - p.face);
          if (da > Math.PI) da = Math.PI * 2 - da;
          if (da > ARC_LIMIT) continue;
          targets.push({ e, mult: da <= FRONT ? 1 : 0.6 });
        }
        const kd = weaponKind(g);
        if (kd === 'melee') {
          pushFx(g, { t: 'slash', x: p.x, y: p.y, ang: p.face, dist: dist(near, p), life: 0.16 + av * 0.015, max: 0.16 + av * 0.015, big: isCrit, variant: av });
        } else {
          // 远程/法术：从武器尖端飞出投射物
          const ax = p.x + Math.cos(p.face) * 17, ay = p.y + Math.sin(p.face) * 17;
          const ws = (typeof WSTYLE !== 'undefined' && g.gear.weapon && WSTYLE[g.gear.weapon.img]) || { c: '#cfe8ff', c2: '#ffffff' };
          pushFx(g, { t: 'bolt', kd, x0: ax, y0: ay, x1: near.x, y1: near.y, c: ws.c, c2: ws.c2,
                      life: kd === 'gun' ? 0.09 : 0.13, max: kd === 'gun' ? 0.09 : 0.13, big: isCrit, variant: av });
        }
      }
      // 分裂/弹射词条：额外命中最近的 N 个（全武器通用，投射物对近战武器等价换算）
      const es = (g.mods.split || 0)
        + (g.weapon === 'lightning' ? 0 : (g.mods.chain || 0))
        + (g.weapon === 'slash' ? (g.mods.projectiles || 0) : 0);
      if (es > 0) {
        const cand = g.enemies.filter(e => e && e.hp > 0 && !targets.some(t => t.e === e)
            && dist(e, p) <= p.range + e.r + 20 && inViewOf(g, e))
          .sort((a, b) => dist(a, p) - dist(b, p)).slice(0, es);
        for (const e of cand) {
          targets.push({ e, mult: 0.6 });
          // 弹片视觉：从主目标飞向额外目标
          const src = targets[0] && targets[0].e ? targets[0].e : p;
          pushFx(g, { t: 'shard', x: src.x, y: src.y, x2: e.x, y2: e.y, color: '#ffd08a',
                      life: 0.16, max: 0.16, hitR: (e.r || 10) * 1.2 });
        }
      }
      // 穿透词条：沿攻击朝向额外命中（直线穿透），全武器通用
      const ep = g.mods.pierce || 0;
      if (ep > 0) {
        const fx2 = Math.cos(p.face), fy2 = Math.sin(p.face);
        const cand = g.enemies.filter(e => {
          if (!e || e.hp <= 0 || targets.some(t => t.e === e)) return false;
          const dx = e.x - p.x, dy = e.y - p.y;
          const along = dx * fx2 + dy * fy2;
          if (along < 0 || along > p.range + e.r + 20) return false;
          return Math.abs(-dx * fy2 + dy * fx2) <= 34 + e.r;
        }).sort((a, b) => dist(a, p) - dist(b, p)).slice(0, ep);
        for (const e of cand) {
          targets.push({ e, mult: 0.7 });
          pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#8ab4ff', life: 0.15, max: 0.15, r: (e.r || 10) * 1.2 });
        }
        if (cand.length) {
          const far = cand[cand.length - 1];
          pushFx(g, { t: 'line', x: p.x, y: p.y, x2: far.x, y2: far.y, color: '#8ab4ff', life: 0.15, max: 0.15 });
        }
      }
      g._curSkill = '普攻';
      g._curSrc = '普攻';
      if (g._atkStat) { g._atkStat.atk++; if (isCrit) g._atkStat.crit++; }
      for (const h of targets) { if (h.e && h.e.hp > 0) dealDamage(g, h.e, dmg * h.mult, { crit: isCrit }); }
      // 传说·龙息：扇形火焰
      if (hasUnique(g, 'dragonbreath') && g.rng() < 0.22) {
        pushFx(g, { t: 'breath', x: p.x, y: p.y, ang: p.face, r: 150, life: 0.3, max: 0.3 });
        for (const e of g.enemies.slice()) {
          if (!e || e.hp <= 0) continue;
          const dx = e.x - p.x, dy = e.y - p.y;
          if (Math.hypot(dx, dy) > 150 + e.r) continue;
          let da = Math.abs(Math.atan2(dy, dx) - p.face);
          if (da > Math.PI) da = Math.PI * 2 - da;
          if (da > 0.62) continue;
          dealDamage(g, e, dmg * 1.5, { crit: isCrit, src: '传说·龙息' });
          e.poisonT = Math.max(e.poisonT || 0, 2);
          e.poisonDmg = Math.max(e.poisonDmg || 0, dmg * 0.2);
          e.poisonTick = 0.5;
        }
      }
      // 武器基础技能：从已就绪的技能里随机放一个
      if (g._skStat) g._skSite = '普攻后';
      applyWeaponSkill(g, p, near, dmg, isCrit, weaponSkills(g));
      if (g._skStat) g._skSite = null;
      // 机制：onHit / onCrit
      triggerMechs(g, 'onHit', near, dmg, isCrit);
      if (isCrit) triggerMechs(g, 'onCrit', near, dmg, true);
      // 传说：回响（18% 概率立即追加一击）
      if (hasUnique(g, 'echo') && g.rng() < 0.18) {
        p.atkCd = 0;
        pushFx(g, { t: 'afterimage', x: p.x - Math.cos(p.face) * 12, y: p.y - Math.sin(p.face) * 12, color: '#9adcff', life: 0.32, max: 0.32 });
        pushFx(g, { t: 'text', x: p.x, y: p.y - 40, txt: '回响', color: '#9adcff', life: 0.5, max: 0.5 });
      }
      // 传说：镜像（分身从对侧同步挥砍）
      if (hasUnique(g, 'mirror') && near && g.rng() < 0.25) {
        const mxx = p.x - Math.cos(p.face) * 36, myy = p.y - Math.sin(p.face) * 36;
        pushFx(g, { t: 'mirror', x: mxx, y: myy, ang: p.face, life: 0.32, max: 0.32 });
        for (const h of targets) { if (h.e && h.e.hp > 0) dealDamage(g, h.e, dmg * 0.7, { src: '传说·镜像' }); }
      }
      g._curSrc = null;   // 归因窗口结束：后面未标记的伤害一律记为「其他」，便于发现漏标来源
    }

    /* --- 敌人行动 --- */
    for (let i = g.enemies.length - 1; i >= 0; i--) {
      const e = g.enemies[i];
      if (!e || e.hp <= 0) continue;
      e.flash = Math.max(0, e.flash - dt);
      if (e.slowT > 0) e.slowT = Math.max(0, e.slowT - dt);
      if (e.spawn > 0) e.spawn = Math.max(0, e.spawn - dt);
      // 中毒：每 0.5 秒结算一次
      if (e.poisonT > 0) {
        e.poisonT -= dt;
        e.poisonTick = (e.poisonTick || 0) - dt;
        if (e.poisonTick <= 0) {
          e.poisonTick = 0.5;
          dealDamage(g, e, e.poisonDmg || 1, { silent: true, noKnock: true, noChain: true, src: '毒伤' });
          pushFx(g, { t: 'text', x: e.x, y: e.y - e.r - 4, txt: '毒', color: '#7dff9b', life: 0.5, max: 0.5 });
        }
        if (e.hp <= 0) continue;
      }
      if (e.stun > 0) {
        e.stun = Math.max(0, e.stun - dt);
        if (e.stun > 0) continue;
      }
      if (e.fuseT > 0) {
        e.fuseT = Math.max(0, e.fuseT - dt);
        e.fuse = 1 - e.fuseT / 0.6;
        if (e.fuseT <= 0) {
          // 引信烧完：原地爆炸（玩家已跑开就安全）
          const R = e.blast || 78;
          pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#ff8a3a', life: 0.34, max: 0.34, r: R });
          pushFx(g, { t: 'corpseblast', x: e.x, y: e.y, r: R, life: 0.34, max: 0.34 });
          for (const e2 of g.enemies.slice()) {
            if (e2 && e2.hp > 0 && e2 !== e && Math.hypot(e2.x - e.x, e2.y - e.y) <= R) dealDamage(g, e2, e.atk * 1.2, { noChain: true, src: '自爆波及' });
          }
          if (Math.hypot(p.x - e.x, p.y - e.y) <= R + p.r) { hurtPlayer(g, Math.min(e.atk, 26), e); if (g.over) return; }
          g.shake = Math.min(3, (g.shake || 0) + 0.6);
          e.hp = 0; killEnemy(g, e);
          continue;
        }
        continue;   // 引信期间站住不动
      }
      if (g.freezeT > 0) continue;   // 传说·时停：全场冻结
      if (e.kx || e.ky) {
        // 层主抗击退：位移大幅折扣 + 衰减更快，避免被持续推走
        const kbMul = e.boss ? 0.18 : 1;
        e.x += e.kx * kbMul; e.y += e.ky * kbMul;
        const kbDamp = e.boss ? 0.5 : 0.78;
        e.kx *= kbDamp; e.ky *= kbDamp;
        if (Math.abs(e.kx) < 0.4) e.kx = 0;
        if (Math.abs(e.ky) < 0.4) e.ky = 0;
      }
      const d = dist(p, e);
      // 视野激活：玩家走进范围才追；跑远则脱战回归
      if (e.boss) e.aggro = true;
      else {
        // 怪物守在自己的区域：玩家走进警戒范围才反应，追出太远就回巢
        const homeD = Math.hypot((e.homeX ?? e.x) - e.x, (e.homeY ?? e.y) - e.y);
        if (!e.aggro && d < (e.sight || 150)) e.aggro = true;
        else if (e.aggro && (d > 430 || homeD > 260)) e.aggro = false;
      }
      if (e.aggro) {
        // 视野外快速接近：出屏生成后不会让玩家干等
        let rushMul = 1;
        if (e._rush) {
          if (d < 180) e._rush = false;
          else rushMul = 1 + 4.0 * Math.max(0, Math.min(1, (d - 180) / 260));
        }
        const spdMul0 = ((e.slowT > 0) ? 0.6 : 1) * rushMul;

        if (e.ai === 'explode') {
          /* 自爆虫：贴身引爆，玩家必须拉开距离或用远程点掉 */
          if (d > e.r + p.r + 6) {
            e.x += (p.x - e.x) / d * e.speed * spdMul0 * dt;
            e.y += (p.y - e.y) / d * e.speed * spdMul0 * dt;
            // 接近时闪烁预警
            e.fuse = Math.max(0, Math.min(1, 1 - (d - 40) / 90));
          } else if ((e.fuseT || 0) <= 0) {
            // 进入范围：点燃引信，0.45 秒后爆炸（给玩家逃跑窗口）
            e.fuseT = 0.6;
          } else {
            // 引爆
            const R = e.blast || 92;
            pushFx(g, { t: 'ring', x: e.x, y: e.y, color: '#ff8a3a', life: 0.34, max: 0.34, r: R });
            pushFx(g, { t: 'corpseblast', x: e.x, y: e.y, r: R, life: 0.34, max: 0.34 });
            for (const e2 of g.enemies.slice()) {
              if (e2 && e2.hp > 0 && e2 !== e && Math.hypot(e2.x - e.x, e2.y - e.y) <= R) dealDamage(g, e2, e.atk * 1.2, { noChain: true, src: '自爆波及' });
            }
            if (Math.hypot(p.x - e.x, p.y - e.y) <= R + p.r) { hurtPlayer(g, e.atk, e); if (g.over) return; }
            g.shake = Math.min(3, (g.shake || 0) + 0.7);
            e.hp = 0; killEnemy(g, e);
            continue;
          }
        } else if (e.ai === 'shoot') {
          /* 暗箭手：保持距离射击，逼玩家主动压上 */
          const keep = e.keep || 92;
          if (d > keep + 40) {
            e.x += (p.x - e.x) / d * e.speed * spdMul0 * dt;
            e.y += (p.y - e.y) / d * e.speed * spdMul0 * dt;
          } else if (d < keep - 46) {
            e.x -= (p.x - e.x) / d * e.speed * 0.9 * dt;
            e.y -= (p.y - e.y) / d * e.speed * 0.9 * dt;
          } else {
            // 侧向绕行，不站桩
            const px2 = -(p.y - e.y) / (d || 1), py2 = (p.x - e.x) / (d || 1);
            e.x += px2 * e.speed * 0.5 * dt * (e._side || 1);
            e.y += py2 * e.speed * 0.5 * dt * (e._side || 1);
            if (!e._side) e._side = g.rng() < 0.5 ? 1 : -1;
          }
          e.cd -= dt;
          if (e.cd <= 0 && d <= (e.shootR || 130)) {
            e.cd = Math.max(TUNE.shootCdMin, 5.0 - pressureOf(g) * 30 * TUNE.shootCdGrow);
            const ang2 = Math.atan2(p.y - e.y, p.x - e.x);
            g.eproj.push({ x: e.x, y: e.y, vx: Math.cos(ang2) * 190, vy: Math.sin(ang2) * 190, dmg: e.atk, life: 1.4, r: 5, color: e.color });
            pushFx(g, { t: 'ring', x: e.x, y: e.y, color: e.color, life: 0.16, max: 0.16, r: 14 });
          }
        } else if (d > e.r + p.r - 4) {
          e.x += (p.x - e.x) / d * e.speed * spdMul0 * dt;
          e.y += (p.y - e.y) / d * e.speed * spdMul0 * dt;
        } else {
          e.cd -= dt;
          if (e.cd <= 0) {
            e.cd = 0.9;
            hurtPlayer(g, e.atk, e);
            if (g.over) return;
          }
        }
      } else {
        // 待机：在出生点附近小范围游荡
        e.wanderT = (e.wanderT || 0) - dt;
        if (e.wanderT <= 0) {
          e.wanderT = 1.2 + g.rng() * 2.2;
          e.wanderA = g.rng() * Math.PI * 2;
        }
        const hx = (e.homeX ?? e.x) - e.x, hy = (e.homeY ?? e.y) - e.y;
        const dh = Math.hypot(hx, hy);
        if (dh > 70) {
          e.x += hx / dh * e.speed * 0.6 * dt;
          e.y += hy / dh * e.speed * 0.6 * dt;
        } else {
          e.x += Math.cos(e.wanderA) * e.speed * 0.22 * dt;
          e.y += Math.sin(e.wanderA) * e.speed * 0.22 * dt;
        }
      }
    }

    /* --- 敌方投射物（暗箭手） --- */
    if (g.eproj && g.eproj.length) {
      for (let i = g.eproj.length - 1; i >= 0; i--) {
        const pr = g.eproj[i];
        pr.life -= dt;
        pr.x += pr.vx * dt; pr.y += pr.vy * dt;
        if (pr.life <= 0) { g.eproj.splice(i, 1); continue; }
        if (Math.hypot(p.x - pr.x, p.y - pr.y) < p.r + pr.r) {
          hurtPlayer(g, Math.min(pr.dmg, 28));   // 远程伤害设上限，避免高层指数爆炸
          pushFx(g, { t: 'ring', x: pr.x, y: pr.y, color: pr.color, life: 0.22, max: 0.22, r: 20 });
          g.eproj.splice(i, 1);
          if (g.over) return;
        }
      }
    }

    /* --- 地雷 --- */
    for (let i = g.mines.length - 1; i >= 0; i--) {
      const m = g.mines[i];
      if (!m) continue;
      m.life -= dt; m.armed -= dt;
      if (m.life <= 0) { g.mines.splice(i, 1); continue; }
      if (m.armed > 0) continue;
      for (const e of g.enemies) {
        if (e && e.hp > 0 && dist(e, m) < e.r + 14) {
          const mR = g.syn.has('mineBlast') ? 111 : 60;   // 地爆：半径 +85%
          for (const e2 of g.enemies.slice()) {
            if (e2 && e2.hp > 0 && dist(e2, m) < mR) dealDamage(g, e2, m.dmg, { src: '地雷' });
          }
          pushFx(g, { t: 'ring', x: m.x, y: m.y, color: '#ff8040', life: 0.3, max: 0.3, r: mR });
          g.mines.splice(i, 1);
          // 质变·雷区：连锁引爆附近地雷（一次性结算，不递归）
          if (g.mut && g.mut.has('mine')) {
            for (let mj = g.mines.length - 1; mj >= 0; mj--) {
              const m2 = g.mines[mj];
              if (!m2 || dist(m2, m) > 110) continue;
              const mR2 = g.syn.has('mineBlast') ? 111 : 60;
              for (const e3 of g.enemies.slice()) if (e3 && e3.hp > 0 && dist(e3, m2) < mR2) dealDamage(g, e3, m2.dmg, { src: '地雷' });
              pushFx(g, { t: 'ring', x: m2.x, y: m2.y, color: '#ffa060', life: 0.3, max: 0.3, r: mR2 });
              g.mines.splice(mj, 1);
            }
          }
          // 地雷觉醒：连锁引爆附近地雷
          if (g.awake === 'mine') {
            for (let mi = g.mines.length - 1; mi >= 0; mi--) {
              const m2 = g.mines[mi];
              if (dist(m2, m) <= 90) {
                for (const e3 of g.enemies.slice()) if (e3 && e3.hp > 0 && dist(e3, m2) <= 60) dealDamage(g, e3, m2.dmg, { src: '地雷' });
                pushFx(g, { t: 'ring', x: m2.x, y: m2.y, color: '#ff8040', life: 0.3, max: 0.3, r: 60 });
                g.mines.splice(mi, 1);
              }
            }
          }
          break;
        }
      }
    }

    /* --- 召唤物 --- */
    for (let i = g.summons.length - 1; i >= 0; i--) {
      const s = g.summons[i];
      s.life -= dt;
      if (s.life <= 0) {
        // 自爆仆从
        if (g.syn && g.syn.has('summonBomb')) {
          for (const e of g.enemies.slice()) if (e && e.hp > 0 && dist(e, s) <= 65) dealDamage(g, e, s.dmg * 2, { src: '召唤物自爆' });
          pushFx(g, { t: 'ring', x: s.x, y: s.y, color: '#b9a0f0', life: 0.3, max: 0.3, r: 65 });
        }
        g.summons.splice(i, 1); continue;
      }
      let tgt = null, td = 1e9;
      for (const e of g.enemies) { if (!inViewOf(g, e)) continue; const d = dist(e, s); if (d < td) { td = d; tgt = e; } }
      if (tgt && td > 30) { s.x += (tgt.x - s.x) / td * 110 * dt; s.y += (tgt.y - s.y) / td * 110 * dt; }
      else if (!tgt) {
        // 没目标就回到主角身边待命，别被甩在原地
        const bx = s.x - g.player.x, by = s.y - g.player.y;
        const bd = Math.hypot(bx, by) || 1;
        if (bd > 56) { s.x -= bx / bd * 96 * dt; s.y -= by / bd * 96 * dt; }
      }
      // 与主角保持间距：贴太近就往外推，避免和主角重叠
      {
        const px = s.x - g.player.x, py = s.y - g.player.y;
        const pd = Math.hypot(px, py) || 1;
        const MINP = 32;
        if (pd < MINP) { s.x = g.player.x + px / pd * MINP; s.y = g.player.y + py / pd * MINP; }
      }
      // 召唤物之间互相分开，避免叠成一坨
      for (const o of g.summons) {
        if (o === s) continue;
        const ox = s.x - o.x, oy = s.y - o.y;
        const od = Math.hypot(ox, oy);
        if (od > 0.01 && od < 22) {
          const push = (22 - od) * 0.5;
          s.x += ox / od * push; s.y += oy / od * push;
        } else if (od <= 0.01) {
          s.x += (g.rng() - 0.5) * 6; s.y += (g.rng() - 0.5) * 6;
        }
      }
      s.cd -= dt;
      if (tgt && s.cd <= 0 && td < 90) {
        s.cd = 0.8;
        const d = dealDamage(g, tgt, s.dmg, { src: '召唤物' });
        pushFx(g, { t: 'line', x: s.x, y: s.y, x2: tgt.x, y2: tgt.y, color: '#c0a8ff', life: 0.12, max: 0.12 });
        // 血契：召唤物伤害吸血
        if (g.syn && g.syn.has('bloodPact')) {
          healPlayer(g, Math.max(1, Math.round(d * 0.06)), '协同·血契');
        }
      }
    }

    /* --- 特效 --- */
    for (let i = g.fx.length - 1; i >= 0; i--) {
      const f = g.fx[i];
      // 延迟生效：多段刀光/残影按节奏依次出现，而不是同一帧全糊在一起
      if (f.delay > 0) { f.delay -= dt; continue; }
      f.life -= dt;
      if (f.t === 'spark' || f.t === 'bit') {
        f.x += f.vx * dt; f.y += f.vy * dt;
        f.vx *= 0.9; f.vy *= 0.9;
        if (f.t === 'bit') f.vy += 260 * dt;
      }
      if (f.life <= 0) {
        if ((f.t === 'shard' || f.t === 'arc') && f.hitR){
          pushFx(g, { t: 'ring', x: f.x2, y: f.y2, color: f.color, life: 0.18, max: 0.18, r: f.hitR });
        }
        g.fx.splice(i, 1);
      }
    }
    if (g.fx.length > 260) g.fx.splice(0, g.fx.length - 260);
    // 震动衰减
    if (g.shake > 0) g.shake = Math.max(0, g.shake - dt * (14 + g.shake * 2.2));
    if (g.flash > 0) g.flash = Math.max(0, g.flash - dt * 3.6);

    if (g.swiftT > 0) {
      g.swiftT -= dt;
      if (g.swiftT <= 0) { g.swiftT = 0; recalc(g); }
    }

    /* --- 层超时：防止磨不动又不死的僵局 --- */
    g.stageTime += dt;
    // 硬超时：层内超过 165 秒直接判负，杜绝无限僵局
    if (g.stageTime > TUNE.stageLimit + 110) {
      g.over = true; g.win = false; g.paused = true; g.overReason = 'stall';
    }
    if (g.stageTime > TUNE.stageLimit) {
      g.enrage += dt;
      // 层主也随时间掉血，避免打不动的僵局
      for (const e of g.enemies) if (e && e.boss && e.hp > 0) { e.hp -= e.maxHp * 0.02 * dt; if (e.hp <= 0) killEnemy(g, e); }
      // 每秒流失 2% 最大生命，逼玩家结束
      p.hp -= p.maxHp * 0.02 * dt;
      if (p.hp <= 0) { p.hp = 0; g.over = true; g.win = false; g.paused = true; g.overReason = 'drain'; }
      if (!g.noFx && g.fx.length < 200 && g.fxRng() < 0.15) {
        pushFx(g, { t: 'text', x: p.x + (g.fxRng()-0.5)*30, y: p.y - 20, txt: '⏳', color: '#ff6b6b', life: 0.7, max: 0.7 });
      }
    }

    /* --- 清层：每 5 层召唤层主，其余直接进入下一层 --- */
    if (g.kills >= g.killsNeed && !g.stageReady && !g.bossActive) {
      if (g.depth % 5 === 0) spawnBoss(g);
      else nextStage(g);
    }
  }

  function pickupDrop(g, i) {
    const d = g.drops[i];
    if (!d) return;
    g.drops.splice(i, 1);
    const it = d.item;
    // 自动卖出：无机制、无传说、无套装的纯属性件，打不过同槽已有最好的就直接卖
    const plain = !it.mech && !it.unique && !it.setId;
    if (plain) {
      const cur = g.gear[it.slot];
      let bestS = cur ? itemScore(cur) : 0;
      for (const p of g.pool[it.slot]) { const sc = itemScore(p); if (sc > bestS) bestS = sc; }
      if (itemScore(it) <= bestS) {
        g.autoSold = (g.autoSold || 0) + 1;
        addLog(g, `丢弃 ${it.name}（战力低于同槽）`);
        pushFx(g, { t: 'ring', x: d.x, y: d.y, color: '#c8a05a', life: 0.25, max: 0.25, r: 14 });
        // 顺手清掉包裹里同槽更差的无特效件
        const arr0 = g.pool[it.slot];
        for (let k = arr0.length - 1; k >= 0; k--) {
          const p0 = arr0[k];
          if (p0 && !p0.mech && !p0.unique && !p0.setId && itemScore(p0) <= bestS) {
            g.autoSold = (g.autoSold || 0) + 1; arr0.splice(k, 1);
          }
        }
        return;
      }
    }
    if (!g.gear[it.slot]) {
      g.gear[it.slot] = it; recalc(g);
      addLog(g, it.mech ? `装备 ${it.base}·${MECHANICS[it.mech].name}` : `装备 ${it.base}`);
    } else {
      g.pool[it.slot].push(it);
      addLog(g, it.mech ? `${it.base}·${MECHANICS[it.mech].name}` : `${it.base}`);
    }
    pushFx(g, { t: 'ring', x: d.x, y: d.y, color: it.color, life: 0.3, max: 0.3, r: 18 });
  }

  function nearestEnemy(g) {
    let near = null, nd = 1e9;
    for (const e of g.enemies) {
      if (e.hp <= 0) continue;
      const d = dist(e, g.player);
      if (d < nd) { nd = d; near = e; }
    }
    return near;
  }

  // 视野内最近的敌人：玩家自动移动/攻击只针对看得见的目标（不会跑去追屏幕外的怪）
  function nearestEnemyInView(g) {
    let near = null, nd = 1e9;
    for (const e of g.enemies) {
      if (e.hp <= 0 || !inViewOf(g, e)) continue;
      const d = dist(e, g.player);
      if (d < nd) { nd = d; near = e; }
    }
    return near;
  }

  /* 每秒治疗封顶：后期吸血量随 DPS 线性增长，不加限制时承伤永远追不上回复。
     超出秒上限的部分直接作废（并计入 healCut 账目，便于复查封顶强度）。 */
  /* 续航总等级：sustain 类机制的等级之和（至少 1）。秒疗与秒盾上限都按它放宽，
     这样"投资续航"有边际收益，但天花板仍然可控。 */
  function sustainLv(g) {
    let t = 0; const lv = g.mechLv || {};
    for (const k in lv) if (MECH_CLASS[k] === 'sustain') t += lv[k];
    return Math.max(1, t);
  }

  function healPlayer(g, amt, src) {
    const p = g.player, out = { got: 0, over: 0 };
    if (!p || !(amt > 0)) return out;
    const cap = p.maxHp * TUNE.healRateCap * (1 + (TUNE.healRateStack || 0) * (sustainLv(g) - 1));
    if (cap > 0) {
      const sec = Math.floor(g.time);
      if (g._healSec !== sec) { g._healSec = sec; g._healAcc = 0; }
      const left = cap - g._healAcc;
      if (left <= 0) { recSurv(g, 'healCut', src, amt); return out; }
      if (amt > left) { recSurv(g, 'healCut', src, amt - left); amt = left; }
      g._healAcc += amt;
    }
    const before = p.hp;
    p.hp = Math.min(p.maxHp, p.hp + amt);
    out.got = p.hp - before;
    out.over = Math.max(0, amt - out.got);   // 满血溢出，交由调用方决定是否转盾
    recSurv(g, 'heal', src, out.got);
    return out;
  }

  function hurtPlayer(g, raw, e) {
    const p = g.player, r = g.res;
    let dmg = Math.max(1, Math.round(raw));
    const from = e ? (e.kname || e.kind || '未知怪') : '弹幕';
    /* 单次爆发封顶：旧版后期一下 647 点 vs 生命上限 237，
       四分之一的局被一发秒杀——生死取决于走位蹭到一下，而不是 build 好坏。
       超出部分计入"格挡"账目，方便复查封顶触发频率。 */
    const hitCap = TUNE.hitCapPct > 0 ? Math.max(1, Math.round(p.maxHp * TUNE.hitCapPct)) : Infinity;
    if (dmg > hitCap) {
      recSurv(g, 'clamp', from, dmg - hitCap);
      dmg = hitCap;
      pushFx(g, { t: 'text', x: p.x - 14, y: p.y - 34, txt: '格挡', color: '#ffd75c', life: 0.5, max: 0.5 });
    }
    recSurv(g, 'raw', from, dmg);
    // 传说：幽影（概率闪避）
    if (hasUnique(g, 'wraith') && g.rng() < 0.25) {
      recSurv(g, 'dodge', '幽影', 1);
      p.wraithT = 0.7;
      pushFx(g, { t: 'smoke', x: p.x, y: p.y, life: 0.42, max: 0.42 });
      pushFx(g, { t: 'text', x: p.x, y: p.y - 40, txt: '闪避', color: '#c8b4ff', life: 0.6, max: 0.6 });
      return 0;
    }
    // 传说：守护（每层免死一次）
    if (hasUnique(g, 'guardian') && !g.guardUsed && p.hp - dmg <= 0) {
      g.guardUsed = true;
      p.hp = 1;
      recSurv(g, 'guard', '守护', 1);
      pushFx(g, { t: 'shieldBurst', x: p.x, y: p.y, life: 0.6, max: 0.6 });
      pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#ffd75c', life: 0.5, max: 0.5, r: 90 });
      pushFx(g, { t: 'text', x: p.x, y: p.y - 34, txt: '守护!', color: '#ffd75c', life: 1.1, max: 1.1, crit: true });
      g.shake = Math.min(11, (g.shake || 0) + 5);
      if (!g.noFx) g.hitstop = Math.max(g.hitstop || 0, 0.05);
      return 0;
    }
    // 传说：后跃（受击时概率跃开脱离包围）
    if (hasUnique(g, 'backstep') && g.time > (g._bsCd || 0) && g.rng() < 0.4) {
      const nb = nearestEnemy(g);
      if (nb) {
        g._bsCd = g.time + 2.5;
        const a = Math.atan2(p.y - nb.y, p.x - nb.x);
        const ox = p.x, oy = p.y;
        p.x += Math.cos(a) * 46;
        p.y += Math.sin(a) * 46;
        pushFx(g, { t: 'line', x: ox, y: oy, x2: p.x, y2: p.y, color: '#9adcff', life: 0.28, max: 0.28 });
        pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#9adcff', life: 0.3, max: 0.3, r: 34 });
        pushFx(g, { t: 'text', x: p.x, y: p.y - 40, txt: '后跃', color: '#9adcff', life: 0.6, max: 0.6 });
      }
    }
    // 减伤
    if (r.dr > 0) {
      const nd = Math.max(1, Math.round(dmg * (1 - r.dr)));
      const saved = dmg - nd;
      recSurv(g, 'blocked', '减伤', saved);
      dmg = nd;
      /* 铁壁·蓄能：挡掉的伤害不再凭空消失，攒够最大生命的 25% 就兑现成一次回血。
         这是"扛"与"回"之间的桥——让纯减伤也变成可感知的续航，而不是只换个数字。
         走 healPlayer，因此照样吃秒疗封顶，不会额外开出无上限的口子。 */
      if (saved > 0 && (g.mechCounts.guard || 0) > 0) {
        r.guardBank = (r.guardBank || 0) + saved;
        const need = Math.max(1, Math.round(p.maxHp * TUNE.guardBankNeed));
        if (r.guardBank >= need) {
          r.guardBank -= need;
          const got = healPlayer(g, Math.round(p.maxHp * TUNE.guardBankHeal), '铁壁·蓄能').got;
          pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#7ec8ff', life: 0.5, max: 0.5, r: 82 });
          pushFx(g, { t: 'text', x: p.x - 18, y: p.y - 54, txt: got > 0 ? '蓄能 +' + Math.round(got) : '蓄能·封顶', color: '#7ec8ff', life: 1, max: 1, crit: true });
          if (!g.noFx) g.shake = Math.min(9, (g.shake || 0) + 2);
        }
      }
    }
    // 护盾先吃
    if (r.shield > 0) {
      const absorb = Math.min(r.shield, dmg);
      r.shield -= absorb; dmg -= absorb;
      recSurv(g, 'absorb', '护盾', absorb);
      pushFx(g, { t: 'text', x: p.x + 12, y: p.y - 30, txt: '⛨' + Math.round(absorb), color: '#8ab4ff', life: 0.7, max: 0.7 });
      // 质变·荆棘：护盾破碎时对周围造成最大生命 40% 伤害
      if (r.shield <= 0 && absorb > 0 && g.mut && g.mut.has('shield')) {
        const thorn = Math.round(p.maxHp * 0.4);
        for (const e of g.enemies.slice()) if (e && e.hp > 0 && dist(e, p) <= 105) dealDamage(g, e, thorn, { src: '质变·荆棘' });
        pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#7ee0a0', life: 0.4, max: 0.4, r: 105 });
        pushFx(g, { t: 'text', x: p.x, y: p.y - 40, txt: '荆棘!', color: '#7ee0a0', life: 1, max: 1 });
      }
      // 盾爆：护盾被打破时炸一圈
      if (r.shield <= 0 && g.syn && g.syn.has('shieldBomb')) {
        const bombMult = g.up.master === 'guardian' ? 7.5 : 3;
        for (const e of g.enemies.slice()) if (e && e.hp > 0 && dist(e, p) <= 85) dealDamage(g, e, absorb * bombMult, { src: '盾爆' });
        pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#8ab4ff', life: 0.35, max: 0.35, r: 85 });
      }
    }
    if (dmg > 0) {
      p.hp -= dmg; p.flash = 0.16;
      g.res.lastHitT = g.time;
      recSurv(g, 'taken', from, dmg);
      // 荆棘：反弹伤害给周围敌人（血越少扎得越狠，反弹掉的血按比例回收）
      if (g.res.thornsPct > 0) {
        const lost = 1 - Math.max(0, p.hp) / Math.max(1, p.maxHp);       // 0=满血 → 1=空血
        const back = Math.max(1, Math.round(dmg * g.res.thornsPct * (1 + lost)));
        let reflected = 0;
        for (const e of g.enemies.slice()) {
          if (e && e.hp > 0 && dist(e, p) <= 80) {
            const hb = e.hp;
            dealDamage(g, e, back, { src: '荆棘反伤' });
            reflected += Math.max(0, hb - e.hp);
          }
        }
        const leeched = healPlayer(g, Math.round(reflected * (g.res.thornsLeech || 0.15)), '荆棘·汲取').got;
        pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#e0a05c', life: 0.28, max: 0.28, r: 80 });
        if (leeched > 0) pushFx(g, { t: 'text', x: p.x + 16, y: p.y - 46, txt: '+' + Math.round(leeched), color: '#e0a05c', life: 0.8, max: 0.8 });
      }
      pushFx(g, { t: 'text', x: p.x, y: p.y - 22, txt: '-' + Math.round(dmg), color: '#ff6b6b', life: 0.8, max: 0.8 });
      // 反伤：对攻击者周围造成伤害
      if (r.thorns > 0) {
        for (const e of g.enemies.slice()) {
          if (e && e.hp > 0 && dist(e, p) <= 70) dealDamage(g, e, r.thorns, { src: '反伤' });
        }
        pushFx(g, { t: 'ring', x: p.x, y: p.y, color: '#e0a05c', life: 0.3, max: 0.3, r: 70 });
      }
    }
    // 传说：荆棘甲（受击反弹）
    if (hasUnique(g, 'thornmail')) {
      for (const e of g.enemies.slice()) {
        if (e && e.hp > 0 && dist(e, p) <= 110) dealDamage(g, e, raw * 0.8, { src: '传说·荆棘甲' });
      }
      pushFx(g, { t: 'thornRing', x: p.x, y: p.y, life: 0.36, max: 0.36 });
    }
    // 传说：灵魂收割（受伤损失一半灵魂）
    if (hasUnique(g, 'soulharvest') && (g._souls || 0) > 0) {
      g._souls = Math.floor(g._souls / 2);
      pushFx(g, { t: 'text', x: p.x, y: p.y - 46, txt: '灵魂溃散', color: '#b48cff', life: 0.7, max: 0.7 });
    }
    triggerMechs(g, 'onHurt', null, p.atk, false);
    if (p.hp <= 0) { p.hp = 0; g.over = true; g.win = false; g.paused = true; g.overReason = 'dead'; }
  }

  /* ============================================================
     关卡推进
     ============================================================ */
  function nextStage(g) {
    g.depth++;
    // 通关时把 stageReady 置位：否则本步末尾的清层判定（kills 仍是上一层的值）会再触发一次 nextStage，深度被多算一层
    if (g.depth > TUNE.maxDepth) { g.over = true; g.win = true; g.paused = true; g.stageReady = true; return; }
    g.kills = 0;
    g.stageTime = 0; g.enrage = 0; g.guardUsed = false;
    const ramp = g.depth === 2 ? 0.62 : (g.depth === 3 ? 0.82 : 1);
    g.killsNeed = Math.max(16, Math.round(TUNE.killsPerStage * (1 + (g.depth - 1) * TUNE.killsGrow) * ramp));
    g.stageReady = false; g.paused = false;
    {
      healPlayer(g, g.player.maxHp * TUNE.healPerStage, '清层回血');
    }
    // 路线效果（只作用于本层）
    const route = g.nextRoute; g.nextRoute = null;
    g.routeMod = null;
    if (route === 'rest') {
      g.killsNeed = 6;
      g.player.hp = g.player.maxHp;
    } else if (route === 'vault') {
      g.killsNeed = Math.max(4, Math.round(g.killsNeed * 0.5));
      g.choiceBonus = 1;
    } else if (route === 'elite') {
      g.killsNeed = Math.max(6, Math.round(g.killsNeed * 0.7));
      g.routeMod = { hp: 1.5, atk: 1.35 };
    }
    if (g.perkFx && g.perkFx.choiceBonus) g.choiceBonus = (g.choiceBonus || 0) + g.perkFx.choiceBonus;
    addLog(g, `深度 ${g.depth}`);
    openChoices(g);
  }
  function stayStage(g) {
    g.killsNeed += Math.round(g.killsNeed * 0.5);
    g.stageTime = 0; g.enrage = 0;
    g.stageReady = false; g.paused = false;
  }

  /* ============================================================
     装备操作
     ============================================================ */
  function equip(g, slot, idx) {
    const it = (g.pool[slot] || [])[idx];
    if (!it) return false;
    const old = g.gear[slot];
    g.gear[slot] = it;
    g.pool[slot].splice(idx, 1);
    if (old) g.pool[slot].push(old);
    recalc(g);
    if (slot === 'weapon') { addLog(g, `武器技能：${weaponSkills(g).map(k => k.name).join(' / ')}`); }
    return true;
  }
  /* ============================================================
     导出
     ============================================================ */
  return {
    DATA: { MODS, RARITY, TRIGGERS, WEAPONS, WEAPON_MODS, MECHANICS, TIER_W, BASES, SLOTS, SLOT_NAME, AFFIXES, EKINDS, TUNE, SYNERGY, AWAKEN, PREFIX_BY_STAT, SUFFIX, STYLES, UNIQUES, SETS, CURSES, TRIG_MOD, MECH_CLASS, WEAPON_SKILL },
    mulberry32, clamp,
    newGame, step, recalc, choosePerk, PERKS, PERK_BY_ID, playAction, poseOf, ACTIONS, POSE_IDLE, atkAction, makeItem, itemTotals, itemScore, mechCounts, activeBonds, mainMech, hasUnique,
    applyUpgrade, nextStage, stayStage, equip, buildTier, bestTier, weaponKind, WEAPON_KIND,
    makeChoices, chooseItem, skipChoice, openChoices, openPending, UPG_TYPES, previewEquip, MUTATIONS, FX_SKILL, MECH_CLASS, MECH_CONFLICT, CLASS_NAME, mechConflictPenalty,
    SLOTS
  };
});
