/**
 * 终端里一个人跟庄家打。规则引擎自带一个牌桌，这个脚本只是把它接到 stdin 上。
 *
 * 用途是**验证规则引擎**：改完 table.ts 想立刻手测几手，不用开浏览器。
 * 服务端的实际玩法在 packages/web 里，走的也是同一份 Table。
 *
 * 用法：npm run play
 */

import { createInterface } from 'node:readline';
import {
  DEFAULT_RULES,
  RESULT_TEXT,
  Table,
  cardCode,
  mulberry32,
  type HandAction
} from '../src/index.ts';
import { autoActOnce, declineAllInsurance, handLabel, playOutDealer } from './common.ts';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q: string): Promise<string> => new Promise((r) => rl.question(q, r));

const ME = 0;
const BOT = 1;

const ACTION_KEY: Record<string, HandAction> = {
  h: 'hit',
  s: 'stand',
  d: 'double',
  p: 'split',
  r: 'surrender',
};

/** 一直推进到"轮到我"或者"牌局结束"为止，AI 和保险都由 common.ts 代劳 */
async function playRound(table: Table): Promise<void> {
  declineAllInsurance(table);

  let guard = 0;
  while (table.phase === 'playing' && guard++ < 200) {
    const turn = table.turn();
    if (!turn) break;

    if (turn.seat !== ME) {
      autoActOnce(table);
      continue;
    }

    const hand = table.seats[ME].hands[turn.hand];
    const legal = table.legalFor(ME, turn.hand);
    console.log(`\n  你的牌  ${handLabel(hand.cards)}${hand.doubled ? '（已加倍）' : ''}`);
    console.log(`  庄家    ${cardCode(table.dealerCards[0])} + 暗牌`);

    const keys = legal
      .map((a) => {
        const k = Object.entries(ACTION_KEY).find(([, v]) => v === a)?.[0];
        return `${k}=${a}`;
      })
      .join('  ');
    const ans = (await ask(`  [${keys}] > `)).trim().toLowerCase();
    const picked = ACTION_KEY[ans] ?? (legal.includes(ans as HandAction) ? (ans as HandAction) : null);

    if (!picked || !legal.includes(picked)) {
      console.log('  没看懂，按停牌处理。');
      table.act(ME, turn.hand, 'stand');
      continue;
    }
    table.act(ME, turn.hand, picked);
  }
}

function printSettle(table: Table): void {
  const r = table.lastRound;
  if (!r) return;

  console.log(`\n庄家  ${handLabel(r.dealerCards)}${r.dealerBlackjack ? '  天然 21 点' : ''}`);
  console.log('─'.repeat(44));

  for (const s of r.seats) {
    const tag = s.delta > 0 ? '+' : '';
    console.log(`${s.name || `座位 ${s.seat + 1}`}   本局 ${tag}${s.delta}`);
    for (const h of s.hands) {
      const value = handLabel(h.cards);
      const result = RESULT_TEXT[h.result ?? 'lose'];
      const d = (h.delta ?? 0) > 0 ? '+' : '';
      console.log(`  ${value.padEnd(24)} ${result}  ${d}${h.delta ?? 0}`);
    }
    if (s.insurance > 0) {
      console.log(`  保险 ${s.insurance} → ${(s.insuranceDelta ?? 0) >= 0 ? '+' : ''}${s.insuranceDelta ?? 0}`);
    }
  }
  console.log('─'.repeat(44));
}

async function main(): Promise<void> {
  const rules = { ...DEFAULT_RULES };
  const table = new Table({ rules, rng: mulberry32(Date.now() % 2 ** 31) });
  table.sit(ME, '你', rules.startChips);
  table.sit(BOT, 'AI·阿良', rules.startChips, true);

  console.log('\n终端 21 点 · 规则引擎直连（用来手测 table.ts）');
  console.log(`六副牌 · 庄家 17 停 · 21 点赔 3:2 · 本金 ${rules.startChips}\n`);

  for (;;) {
    const me = table.seats[ME];
    if (me.chips < rules.minBet) {
      console.log(`筹码只剩 ${me.chips}，打不动了，退出。`);
      break;
    }

    const cap = Math.min(rules.maxBet, me.chips);
    const raw = await ask(`筹码 ${me.chips}｜下注 ${rules.minBet}–${cap}（回车=${rules.minBet}，q=退出）> `);
    const t = raw.trim().toLowerCase();
    if (t === 'q') break;

    const bet = t === '' ? rules.minBet : Number(t);
    if (!Number.isFinite(bet) || bet < rules.minBet || bet > cap) {
      console.log(`  下注要在 ${rules.minBet}–${cap} 之间。`);
      continue;
    }

    table.setBet(ME, bet);
    table.readyUp(ME, true);
    table.setBet(BOT, bet);
    table.readyUp(BOT, true);
    table.deal();

    await playRound(table);
    playOutDealer(table);
    printSettle(table);
    table.nextRound();
    console.log('');
  }

  rl.close();
  console.log('收工。');
}

void main();
