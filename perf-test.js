// 性能测量：node perf-test.js [enemies] [fx]
const { firefox } = require('/home/sandbox/pw/node_modules/playwright-core');
const http = require('http'), fs = require('fs'), path = require('path');

const ROOT = __dirname;
const PORT = 20000 + Math.floor(Math.random() * 20000);
const NE = parseInt(process.argv[2] || '300', 10);
const NFX = parseInt(process.argv[3] || '220', 10);
const MODE = process.argv[4] || 'mix';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.webp': 'image/webp' };
const srv = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const f = path.join(ROOT, p);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});

(async () => {
  await new Promise(r => srv.listen(PORT, r));
  const browser = await firefox.launch({ executablePath: '/home/sandbox/.cache/ms-playwright/firefox-1572/firefox/firefox', headless: true });
  const page = await browser.newPage({ viewport: { width: 480, height: 900 } });
  page.on('pageerror', e => console.log('PAGEERROR:', e.message));
  await page.goto(`http://localhost:${PORT}/index.html`, { waitUntil: 'load' });
  await page.waitForTimeout(600);

  const out = await page.evaluate(async ({ NE, NFX, MODE }) => {
    // 开始一局
    g = E.newGame(12345);
    g.paused = false;
    g.depth = 25;
    const p = g.player;
    const KINDS = E.DATA.EKINDS;
    // 注入敌人：40% 视野内环绕，60% 视野外
    g.enemies.length = 0;
    for (let i = 0; i < NE; i++) {
      const k = KINDS[i % KINDS.length];
      let ang = Math.random() * 6.283, dd;
      if (MODE === 'in') dd = 60 + Math.random() * 400;
      else if (MODE === 'out') dd = 700 + Math.random() * 400;
      else if (i % 10 < 4) dd = 60 + Math.random() * 400;
      else dd = 700 + Math.random() * 400;
      const x = p.x + Math.cos(ang) * dd, y = p.y + Math.sin(ang) * dd;
      g.enemies.push({
        x, y, homeX: x, homeY: y, aggro: true, sight: 300,
        wanderT: 0, wanderA: 0, hp: k.hp * 3, maxHp: k.hp * 3, atk: k.atk,
        speed: k.speed, r: k.r, color: k.color, xp: k.xp, cd: 0, flash: 0, dead: false,
        spawn: 0, slowT: 0
      });
    }
    // 注入特效（混合类型）
    g.fx.length = 0;
    const types = ['spark', 'text', 'ring', 'beam', 'burst'];
    for (let i = 0; i < NFX; i++) {
      const t = types[i % types.length];
      const x = p.x + (Math.random() - 0.5) * 800, y = p.y + (Math.random() - 0.5) * 1200;
      const o = { t, x, y, life: 0.4, max: 0.5, color: '#ffa040', r: 4, txt: '12', ang: Math.random() * 6.283 };
      g.fx.push(o);
    }

    const bench = (fn, n) => {
      fn(); // warmup
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn();
      return (performance.now() - t0) / n;
    };
    const drawMs = bench(() => draw(), 120);
    const hudMs = bench(() => updateHud(), 60);
    const enemyCount = g.enemies.length;
    const fxCount = g.fx.length;
    return { drawMs, hudMs, enemyCount, fxCount };
  }, { NE, NFX, MODE });

  console.log(JSON.stringify(out, null, 2));
  await browser.close();
  srv.close();
})().catch(e => { console.error(e); process.exit(1); });
