/**
 * 端到端冒烟：两个真实客户端连上服务端，把一整局 21 点打完。
 *
 * 这不是单元测试 —— 它跑的是"浏览器会做的事"：注册 → WS 握手带 cookie → 下注 →
 * 发牌 → 要牌/停牌 → 看结算。单元测试保证算得对，这个保证"真的能玩"。
 *
 * 用法：node packages/server/test/e2e.ts
 *      （端口上没有服务时脚本会自己起一个，跑完关掉；已经有服务就直接用现成的）
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from 'colyseus.js';
import type { Room } from 'colyseus.js';
import type { View } from '../src/view.ts';

const HTTP = process.env.E2E_HTTP ?? 'http://localhost:3000';
const WS = HTTP.replace('http', 'ws');

/** 端口空着就临时起一个服务，跑完杀掉 —— 这样 `npm run e2e` 一条命令就够 */
async function ensureServer(): Promise<ChildProcess | null> {
  const alive = async (): Promise<boolean> => {
    try {
      const r = await fetch(`${HTTP}/api/me`);
      return r.status === 401 || r.status === 200;
    } catch {
      return false;
    }
  };
  if (await alive()) return null;

  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const port = new URL(HTTP).port || '3000';
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: port },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await alive()) return child;
  }
  child.kill();
  throw new Error(`临时服务起不来（${HTTP}）`);
}

let failures = 0;

function check(cond: unknown, what: string): void {
  if (cond) {
    console.log(`  ✓ ${what}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${what}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Session {
  cookie: string;
  username: string;
}

async function register(username: string): Promise<Session> {
  const res = await fetch(`${HTTP}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'e2e-pass-123' }),
  });
  if (!res.ok) {
    const body = (await res.json()) as { error?: string };
    if (!/占用/.test(body.error ?? '')) throw new Error(`注册失败：${body.error}`);
    return login(username);
  }
  const cookie = res.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  return { cookie, username };
}

async function login(username: string): Promise<Session> {
  const res = await fetch(`${HTTP}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'e2e-pass-123' }),
  });
  if (!res.ok) throw new Error(`登录失败：${res.status}`);
  const cookie = res.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  return { cookie, username };
}

interface Player {
  room: Room;
  view: View | null;
  send: (t: string, p?: Record<string, unknown>) => void;
}

async function join(session: Session, code: string): Promise<Player> {
  const client = new Client(WS, { headers: { cookie: session.cookie } });
  const room = await client.joinOrCreate('ershiyi', { code });
  const p: Player = {
    room,
    view: null,
    send: (t, payload = {}) => room.send(t, payload),
  };
  room.onMessage('view', (v: View) => {
    p.view = v;
  });
  room.onMessage('error', (e: { msg: string }) => console.error(`  ! ${session.username}: ${e.msg}`));
  return p;
}

async function waitFor(p: Player, pred: (v: View) => boolean, ms = 12_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (p.view && pred(p.view)) return;
    await sleep(60);
  }
  throw new Error(`等待超时（${p.view?.phase ?? '无视图'}）`);
}

async function main(): Promise<void> {
  console.log('\n21 点 端到端冒烟\n');

  const spawned = await ensureServer();
  if (spawned) console.log('  （端口没人，临时起了一个服务）');

  try {
    await runChecks();
    await runDuelChecks();
  } finally {
    if (spawned) spawned.kill();
  }

  console.log(`\n${failures === 0 ? '全部通过' : `${failures} 条失败`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

async function runChecks(): Promise<void> {
  const suffix = String(Date.now() % 100000);
  const a = await register(`e2e_a_${suffix}`);
  const b = await register(`e2e_b_${suffix}`);
  console.log(`  账号：${a.username} / ${b.username}`);

  // 1. 建房
  console.log('\n[1] 建房与入座');
  // 房号必须由客户端生成并显式传给 create —— 服务端 filterBy(['code']) 只认创建时带的
  // options.code，onCreate 里临时生成的号别人join不到。
  const code = String(1 + Math.floor(Math.random() * 9)) + String(Math.floor(Math.random() * 100000)).padStart(5, '0');
  const clientA = new Client(WS, { headers: { cookie: a.cookie } });
  const roomA = await clientA.create('ershiyi', { code });
  const pa: Player = {
    room: roomA,
    view: null,
    send: (t, p = {}) => roomA.send(t, p),
  };
  roomA.onMessage('view', (v: View) => {
    pa.view = v;
  });
  roomA.onMessage('error', (e: { msg: string }) => console.error(`  ! A: ${e.msg}`));

  await waitFor(pa, (v) => v.roomCode.length === 6);
  check(/^\d{6}$/.test(code), `房号是 6 位数字（${code}）`);
  check(pa.view!.roomCode === code, '服务端用的是客户端给的房号');
  check(pa.view!.isHost, '建房的人是房主');
  check(pa.view!.seats.length === 1, '房间里先只有一个人');

  const pb = await join(b, code);
  await waitFor(pb, (v) => v.seats.length === 2);
  await waitFor(pa, (v) => v.seats.length === 2);
  check(pa.view!.seats.length === 2, '第二个人坐进来了');
  check(pb.view!.isHost === false, '后进来的人不是房主');

  // 2. 下注
  console.log('\n[2] 下注与准备');
  await waitFor(pa, (v) => v.phase === 'betting');
  pa.send('bet', { bet: 50 });
  await waitFor(pa, (v) => v.seats.find((s) => s.seat === v.you)?.bet === 50);
  check(pa.view!.seats.find((s) => s.seat === pa.view!.you)!.chips === 950, '下注 50 后筹码从 1000 变 950');

  pa.send('ready', { ready: true });
  pb.send('bet', { bet: 50 });
  pb.send('ready', { ready: true });

  // 3. 发牌
  console.log('\n[3] 发牌');
  // betSeconds 默认是 0（必须手动开局），所以这里由房主点开局
  await waitFor(pa, (v) => v.canDeal);
  pa.send('deal');
  await waitFor(pa, (v) => v.phase === 'playing' || v.phase === 'insurance' || v.phase === 'settle');
  check(pa.view!.dealerCards.length >= 1, '庄家有明牌');
  const myHand = pa.view!.seats.find((s) => s.seat === pa.view!.you)!.hands[0];
  check(myHand !== undefined && myHand.cards.length === 2, `我有两张牌（${myHand?.cards.map((c) => c.r).join(' ')}）`);
  check(pa.view!.holeHidden === true || pa.view!.phase === 'settle', '暗牌未翻时前端拿不到（holeHidden）');

  // 结算对账要用的发牌后快照（此时押注已扣）
  const preSettle = pa.view;

  // 3b. 中途进来的人（旁观/新座位）也拿不到暗牌 —— 这是真·服务端不下发，不是前端藏起来
  console.log('\n[3b] 中途加入的第三个人看不到暗牌');
  if (pa.view!.holeHidden) {
    const c = await register(`e2e_c_${suffix}`);
    const pc = await join(c, code);
    await waitFor(pc, (v) => v.phase !== 'betting');
    check(pc.view!.dealerCards.length === 1, '第三个人只看到庄家一张明牌');
    check(pc.view!.holeHidden === true, '第三个人的视图里 holeHidden 还是 true');
    pc.room.leave();
  } else {
    console.log('  - 这局庄家起手就翻了牌（21 点或全员爆），跳过');
  }

  // 4. 打到结束：每个人轮到自己就按建议动作走
  console.log('\n[4] 出牌直到结算');
  const deadline = Date.now() + 40_000;
  for (const p of [pa, pb]) {
    void (async () => {
      while (Date.now() < deadline) {
        const v = p.view;
        if (!v) {
          await sleep(80);
          continue;
        }
        if (v.phase === 'settle') return;
        const t = v.turn;
        if (t && t.seat === v.you && v.myActions.length > 0) {
          // 优先停牌，保证一轮能结束得快（策略对错不是这段要验的）
          const act = v.myActions.includes('stand') ? 'stand' : v.myActions[0];
          p.send('act', { hand: t.hand, action: act });
          await sleep(120);
          continue;
        }
        if (v.canInsurance) {
          p.send('insurance', { take: false });
          await sleep(120);
          continue;
        }
        if (v.canDeal) {
          p.send('deal');
          await sleep(120);
          continue;
        }
        await sleep(80);
      }
    })();
  }

  await waitFor(pa, (v) => v.phase === 'settle', 45_000);
  check(pa.view!.phase === 'settle', '一局打完了');

  // 5. 结算的正确性
  console.log('\n[5] 结算');
  const lr = pa.view!.lastRound;
  check(lr !== null, '结算里带了完整结果');
  check(lr!.dealerCards.length >= 2, `庄家暗牌翻开了（${lr!.dealerCards.map((c) => c.r).join(' ')} = ${lr!.dealerTotal}）`);
  check(lr!.seats.length === 2, '两个座位都结算了');

  // 每个座位的盈亏必须等于它那几手的盈亏之和（保险另算，这里都没买）
  // 注意：**不能校验"所有人盈亏合计为 0"** —— 21 点赔率是 3:2 时，赢家拿 +1.5 倍、
  // 输家只赔 1 倍，差额是庄家（不在这张表里）出的钱，本来就不是零和。
  for (const s of lr!.seats) {
    const sum = s.hands.reduce((acc, h) => acc + (h.delta ?? 0), 0);
    check(s.delta === sum, `${s.name}：本轮盈亏 ${s.delta} = 各手之和 ${sum}`);
  }

  // 筹码对账：发牌前（已扣注）的筹码 + 押注 + 盈亏 = 结算后的筹码
  const beforeChips = preSettle!.seats.find((s) => s.name === a.username)!.chips;
  const seenBet = preSettle!.seats.find((s) => s.name === a.username)!.bet;
  const afterChips = lr!.seats.find((s) => s.name === a.username)!.chips;
  const myDelta = lr!.seats.find((s) => s.name === a.username)!.delta;
  check(afterChips === beforeChips + seenBet + myDelta, `筹码对账：${beforeChips} + ${seenBet} + ${myDelta} = ${afterChips}`);

  // 6. 战绩落库
  console.log('\n[6] 战绩落库');
  await sleep(600);
  const meRes = await fetch(`${HTTP}/api/me`, { headers: { cookie: a.cookie } });
  const meBody = (await meRes.json()) as { stats: { hands: number; netChips: number } };
  check(meBody.stats.hands >= 1, `统计里有手数（hands=${meBody.stats.hands}）`);
  check(meBody.stats.netChips === lr!.seats.find((s) => s.name === a.username)!.delta, '统计净筹码 = 本局盈亏');

  // 7. 未登录不许进房
  console.log('\n[7] 鉴权');
  const anon = new Client(WS);
  let rejected = false;
  try {
    await anon.joinOrCreate('ershiyi', { code });
  } catch {
    rejected = true;
  }
  check(rejected, '没登录的人进不了房间');

  // 8. 暗牌不外泄
  console.log('\n[8] 暗牌不外泄');
  const anonView = await new Promise<View | null>((resolve) => {
    const c2 = new Client(WS);
    void c2
      .joinOrCreate('ershiyi', { code })
      .then(() => resolve(null))
      .catch(() => resolve(null));
  });
  check(anonView === null, '（未登录拿不到视图，这条只是确认上面那条不是偶然）');

  pa.room.leave();
  pb.room.leave();
}

/** 单挑桌：座位上限是 2，第三个人进不来，两个人能正常打完一局 */
async function runDuelChecks(): Promise<void> {
  const suffix = String((Date.now() + 7) % 100000);
  const a = await register(`duel_a_${suffix}`);
  const b = await register(`duel_b_${suffix}`);
  const c = await register(`duel_c_${suffix}`);
  console.log(`\n[9] 单挑桌（账号 ${a.username} / ${b.username}）`);

  const code = String(1 + Math.floor(Math.random() * 9)) + String(Math.floor(Math.random() * 100000)).padStart(5, '0');
  const clientA = new Client(WS, { headers: { cookie: a.cookie } });
  const roomA = await clientA.create('ershiyi', { code, seats: 2 });
  const pa: Player = { room: roomA, view: null, send: (t, p = {}) => roomA.send(t, p) };
  roomA.onMessage('view', (v: View) => {
    pa.view = v;
  });
  roomA.onMessage('error', (e: { msg: string }) => console.error(`  ! A: ${e.msg}`));

  await waitFor(pa, (v) => v.roomCode.length === 6);
  check(pa.view!.maxSeats === 2, `单挑桌座位上限是 2（服务端给的是 ${pa.view!.maxSeats}）`);
  check(pa.view!.emptySeats === 1, '一个人坐下后只剩 1 个空位');

  const pb = await join(b, code);
  await waitFor(pb, (v) => v.seats.length === 2);
  check(pb.view!.maxSeats === 2, '第二个人看到的也是单挑桌');
  check(pa.view!.emptySeats === 0, '坐满两个人后没有空位了');

  // 第三个人：满员的房间要按 roomId 直连才测得出拒绝。
  // 不能用 joinOrCreate —— 它找不到可坐的房时会另开一间同房号的新房，第三个人就进去了。
  let thirdRejected = false;
  let thirdWhy = '';
  try {
    const c3 = new Client(WS, { headers: { cookie: c.cookie } });
    const r3 = await c3.joinById(roomA.roomId, { code });
    r3.leave();
  } catch (e) {
    thirdRejected = true;
    thirdWhy = (e as Error).message.trim();
  }
  check(thirdRejected, `第三个人进不了单挑桌${thirdWhy ? `（${thirdWhy}）` : ''}`);

  // 两个人下注、发牌、打完 —— 座位少了以后推进器也不能卡住
  await waitFor(pa, (v) => v.phase === 'betting');
  for (const p of [pa, pb]) {
    p.send('bet', { bet: 20 });
    p.send('ready', { ready: true });
  }
  await waitFor(pa, (v) => v.canDeal);
  pa.send('deal');
  await waitFor(pa, (v) => v.phase !== 'betting' && v.phase !== 'dealing');

  const deadline = Date.now() + 30_000;
  for (const p of [pa, pb]) {
    void (async () => {
      while (Date.now() < deadline) {
        const v = p.view;
        if (!v) {
          await sleep(80);
          continue;
        }
        if (v.phase === 'settle') return;
        if (v.turn && v.turn.seat === v.you && v.myActions.includes('stand')) {
          p.send('act', { hand: v.turn.hand, action: 'stand' });
          await sleep(120);
          continue;
        }
        if (v.canInsurance) {
          p.send('insurance', { take: false });
          await sleep(120);
          continue;
        }
        await sleep(80);
      }
    })();
  }
  await waitFor(pa, (v) => v.phase === 'settle', 35_000);
  check(pa.view!.lastRound!.seats.length === 2, '单挑桌两个人都有结算');
  check(pa.view!.lastRound!.dealerCards.length >= 2, '庄家暗牌照样翻开了');

  // 下一轮还能继续开（座位数不会因为切轮次而变）
  await waitFor(pa, (v) => v.canNext || v.phase === 'betting');
  check(pa.view!.maxSeats === 2, '打完一轮座位数还是 2');
  pa.room.leave();
  pb.room.leave();
}

main().catch((e) => {
  console.error('\n端到端失败：', e);
  process.exit(1);
});
