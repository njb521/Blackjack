/**
 * 生成 README 用的真实截图。
 *
 * 为什么要有这个脚本而不是手工截：
 *  - 每次改完 UI 都能重跑一遍，图不会和代码脱节；
 *  - 用独立数据库 + 固定流程，每次截出来的内容一致（不会出现上一局残留的筹码）。
 *
 * 用法：node scripts/shots.mjs
 * 它会自己起一个带远端调试的 Edge、一个独立的服务，跑完都关掉。
 * 输出：assets/shots/*.png
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

const PORT = 3001;
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = 9333;
const CDP = `http://127.0.0.1:${CDP_PORT}/json/list`;
const OUT = 'assets/shots';
const DATA = 'D:/tmp/ershiyi-shots';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const DESKTOP = { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false };

mkdirSync(OUT, { recursive: true });
rmSync(DATA, { recursive: true, force: true });

// ── 服务：独立数据目录，别碰正式库 ──
const srv = spawn(process.execPath, ['packages/server/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ERSHIYI_DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', (d) => {
  const t = String(d);
  if (!/Warning|trace-warnings|ExperimentalWarning/.test(t)) process.stderr.write(t);
});
for (let i = 0; i < 100; i++) {
  try {
    await fetch(`${BASE}/api/me`);
    break;
  } catch {
    await sleep(200);
  }
}

// ── 浏览器 ──
const browser = spawn(
  EDGE,
  [
    `--remote-debugging-port=${CDP_PORT}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    `--user-data-dir=${DATA}-profile`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let page = null;
for (let i = 0; i < 100; i++) {
  try {
    const targets = await (await fetch(CDP)).json();
    page = targets.find((t) => t.type === 'page');
    if (page) break;
  } catch {
    /* 浏览器还没起来 */
  }
  await sleep(200);
}
if (!page) {
  browser.kill();
  srv.kill();
  throw new Error('浏览器没起来（找不到 CDP 页面）');
}

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0;
const pending = new Map();
ws.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
await new Promise((r) => ws.once('open', r));

const send = (method, params) =>
  new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });

const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) console.error('  eval 出错：', r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
const viewport = (v) => send('Emulation.setDeviceMetricsOverride', v);
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.result.data, 'base64'));
  console.log(`  → ${OUT}/${name}.png`);
};
const click = (text) =>
  ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim().includes(${JSON.stringify(text)}) && !x.disabled);
        if(!b) return 'no-btn'; b.click(); return 'ok'; })()`);
const text = () => ev('document.body.innerText');
const waitFor = async (expr, ms = 15000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await ev(expr)) return true;
    await sleep(120);
  }
  return false;
};
/** 大厅里的开关行：按行内文字找按钮，别用 click('开') —— 那会命中一堆按钮 */
const toggle = (label) =>
  ev(`(() => {
    const row = [...document.querySelectorAll('.switch-row')].find(r => r.textContent.includes(${JSON.stringify(label)}));
    if (!row) return 'no-row';
    const b = row.querySelector('button');
    if (!b) return 'no-btn';
    b.click();
    return 'ok';
  })()`);

await send('Runtime.enable');
await send('Page.enable');

async function boot(user) {
  await viewport(MOBILE);
  await send('Page.navigate', { url: `${BASE}/` });
  await sleep(1200);
  await ev(`fetch('/api/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(user)},password:'abcd1234'})}).then(r=>r.status)`);
  await ev(`location.reload()`);
  await sleep(1500);
}

// ── 1. 大厅 ──
await boot('阿良');
await shot('01-lobby');

// ── 2. 开桌：打开 AI 补位，建一间新房 ──
await toggle('AI 补位');
await sleep(200);
await click('开一间新桌');
await waitFor(`location.pathname !== '/' || document.body.innerText.includes('房号')`, 12000);
await sleep(1500);
await shot('02-table-empty');

// ── 3. 叫 AI 补位 → 下注 → 准备 ──
await click('AI 补位');
await sleep(1200);
await click('100');
await sleep(300);
await click('100');
await sleep(500);
await shot('03-betting');

await click('准备');
await sleep(700);
// 房主点开局
await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='开局' && !b.disabled)`, 8000);
await click('开局');
// 抢在发牌动画（0.22s，逐张 +45ms 延迟）归位前按快门。sleep 再长一点
// 就会和 05-playing 拍到同一帧（实测字节相同的两张图）。
await sleep(130);
await shot('04-dealing');

// ── 4. 轮到我出牌（等到出现 要牌/停牌）──
await waitFor(
  `[...document.querySelectorAll('button')].some(b=>['要牌','停牌'].includes(b.textContent.trim()) && !b.disabled)`,
  25000,
);
await sleep(400);
await shot('05-playing');

console.log(
  '  暗牌未翻时庄家点数：',
  await ev(`document.querySelector('.dealer-label')?.textContent ?? '(无)'`),
  '| 牌靴：',
  await ev(`[...document.querySelectorAll('.topbar span')].map(s=>s.textContent).find(t=>t.includes('牌靴')) ?? '(无)'`),
);

// ── 5. 一直停牌到结算 ──
await ev(`(() => {
  if (window.__auto) clearInterval(window.__auto);
  window.__auto = setInterval(() => {
    const btn = (x) => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === x && !b.disabled);
    if (document.querySelector('.settle-row')) { clearInterval(window.__auto); return; }
    const none = btn('不买'); if (none) { none.click(); return; }
    const stand = btn('停牌'); if (stand) { stand.click(); return; }
    const next = btn('下一局'); if (next) { clearInterval(window.__auto); }
  }, 400);
})()`);
await waitFor(`!!document.querySelector('.settle-row')`, 60000);
await sleep(1200);
await shot('06-settle');

// ── 6. 房规面板 ──
await click('知道了');
await sleep(500);
await ev(`sessionStorage.clear()`);
await send('Page.navigate', { url: `${BASE}/` });
await sleep(1500);
await click('开一间新桌');
await sleep(1800);
await click('规则');
await sleep(600);
await shot('07-rules');

// ── 7. 桌面尺寸 ──
await click('取消');
await sleep(300);
await viewport(DESKTOP);
await sleep(600);
await click('AI 补位');
await sleep(1000);
await click('250');
await sleep(300);
await click('准备');
await sleep(700);
await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='开局' && !b.disabled)`, 8000);
await click('开局');
await sleep(1400);
await shot('08-desktop-table');

// ── 8. 单挑桌：2 个座位 ──
await ev(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '离开'); if (b) b.click(); })()`);
await sleep(800);
await ev(`sessionStorage.clear()`);
await send('Page.navigate', { url: `${BASE}/` });
await sleep(1600);
await toggle('单挑桌');
await sleep(200);
await click('开一间单挑桌');
await waitFor(`document.body.innerText.includes('单挑')`, 12000);
await sleep(1400);
await shot('09-duel-empty');

await click('AI 补位');
await sleep(1200);
await click('100');
await sleep(400);
await click('准备');
await sleep(700);
await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='开局' && !b.disabled)`, 8000);
await click('开局');
await waitFor(
  `[...document.querySelectorAll('button')].some(b=>['要牌','停牌'].includes(b.textContent.trim()) && !b.disabled)`,
  25000,
);
await sleep(400);
await shot('10-duel-playing');

// 顺手拍一张手机上的单挑桌（两个座位在小屏上也要并排，不能挤成一条）
await viewport(MOBILE);
await sleep(600);
await shot('11-duel-mobile');

await viewport(MOBILE);

console.log('\n截图完成');
ws.close();
browser.kill();
srv.kill();
process.exit(0);
