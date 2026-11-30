/**
 * 大批量自动对局，用来验证「结算的数学没改坏」。
 *
 * 只跑规则引擎、不碰网络 —— 十几秒能跑完几十万手基本策略对局，
 * 改完 settleHand / basicStrategy 之后跑一下，庄家优势要是掉出合理区间就说明算错了。
 *
 * 用法：npm run soak
 */

import {
  DEFAULT_RULES,
  RESULT_TEXT,
  Table,
  mulberry32,
  type GameRules,
} from '../src/index.ts';
import { autoActOnce, declineAllInsurance, playOutDealer } from './common.ts';

interface Tally {
  hands: number;
  net: number;
  wagered: number;
  results: Record<string, number>;
  splits: number;
  doubles: number;
  blackjacks: number;
  busts: number;
}

function emptyTally(): Tally {
  return {
    hands: 0,
    net: 0,
    wagered: 0,
    results: {},
    splits: 0,
    doubles: 0,
    blackjacks: 0,
    busts: 0,
  };
}

/** 一个座位、固定本金，按基本策略一直打到破产 */
function runOnce(rules: GameRules, seed: number, rounds: number): Tally {
  const t = emptyTally();
  const table = new Table({ rules, rng: mulberry32(seed) });
  table.sit(0, '玩家', rules.startChips);

  for (let i = 0; i < rounds; i++) {
    const me = table.seats[0];
    if (!me.chips || me.chips < rules.minBet) break;

    table.setBet(0, rules.minBet);
    table.readyUp(0, true);
    table.deal();

    declineAllInsurance(table);
    // 保险阶段如果庄家直接 21，牌局已经结算，这里自然就不会动
    let guard = 0;
    while (table.phase === 'playing' && guard++ < 200) {
      if (!autoActOnce(table)) break;
    }
    playOutDealer(table);

    const lr = table.lastRound;
    if (lr) {
      for (const s of lr.seats) {
        for (const h of s.hands) {
          t.hands += 1;
          t.net += h.delta ?? 0;
          t.wagered += h.bet;
          const r = h.result ?? 'lose';
          t.results[r] = (t.results[r] ?? 0) + 1;
          if (r === 'blackjack') t.blackjacks += 1;
          if (r === 'bust') t.busts += 1;
        }
        if (s.hands.length > 1) t.splits += s.hands.length - 1;
      }
    }
    table.nextRound();
  }

  return t;
}

function main(): void {
  const rounds = Number(process.argv[2] ?? 4000);
  const seed = Number(process.argv[3] ?? 987654321);
  const rules = { ...DEFAULT_RULES };

  const started = Date.now();
  // 本金是按 startChips 给的，一局打不到 rounds 手就破产了，
  // 所以换 5 个不同的种子跑，凑出足够的样本量。
  const merged = emptyTally();
  for (let k = 0; k < 5; k++) {
    const one = runOnce(rules, seed + k * 7919, rounds);
    merged.hands += one.hands;
    merged.net += one.net;
    merged.wagered += one.wagered;
    merged.splits += one.splits;
    merged.blackjacks += one.blackjacks;
    merged.busts += one.busts;
    for (const [k2, v] of Object.entries(one.results)) merged.results[k2] = (merged.results[k2] ?? 0) + v;
  }
  const ms = Date.now() - started;

  const perHand = merged.hands > 0 ? merged.net / merged.hands : 0;
  const edge = merged.wagered > 0 ? -merged.net / merged.wagered : 0;
  const pct = (n: number): string => `${((n / Math.max(1, merged.hands)) * 100).toFixed(2)}%`;

  console.log('\n21 点自动对局 · 基本策略 · 六副牌');
  console.log('─'.repeat(46));
  console.log(`  手数        ${merged.hands}`);
  console.log(`  总押注      ${merged.wagered}`);
  console.log(`  净盈亏      ${merged.net}`);
  console.log(`  每手均值    ${perHand.toFixed(3)}`);
  console.log(`  庄家优势    ${(edge * 100).toFixed(2)}%`);
  console.log(`  耗时        ${ms} ms`);
  console.log('─'.repeat(46));
  for (const [k, v] of Object.entries(merged.results).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${(RESULT_TEXT[k as keyof typeof RESULT_TEXT] ?? k).padEnd(6)} ${String(v).padStart(5)}  ${pct(v)}`);
  }
  console.log(`  分牌次数    ${merged.splits}`);
  console.log('');

  // 基本策略在 6 副牌、庄家 17 停、允许加倍/分牌的条件下，庄家优势约 0.5%。
  // 给到 ±5% 是兜随机波动；真把 A 当成 10 点之类的错，会偏出十几个点。
  if (Math.abs(edge) > 0.05) {
    console.error('庄家优势超出合理区间，结算或策略表可能算错了');
    process.exit(1);
  }
  console.log('数学没问题。\n');
}

main();
