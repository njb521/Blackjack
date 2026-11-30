/**
 * 两个 CLI（play.ts / sim.ts）共用的收尾逻辑。
 *
 * 牌局进到"保险 → 出牌 → 庄家 → 结算"这一段，推进方式都是一样的：
 * 玩家用基本策略自动打完，然后翻暗牌、庄家抽到够、最后结算。
 * 差别只在 play.ts 要等真人按键，所以它自己接管出牌循环，只借这里的收尾。
 */

import { basicStrategy, handValue, type Table } from '../src/index.ts';

/** 庄家明牌的点数，A 按 11 算（基本策略表里 A 那一列就是 11） */
export function upValueOf(table: Table): number {
  const up = table.dealerCards[0];
  if (!up) return 11;
  if (up.r === 'A') return 11;
  const n = Number(up.r);
  return Number.isFinite(n) ? n : 10;
}

/**
 * 让某个座位按基本策略出一手牌。
 * 返回 false 表示这张桌子暂时没人需要动（比如已经进庄家回合了）。
 */
export function autoActOnce(table: Table): boolean {
  const turn = table.turn();
  if (!turn) return false;
  const st = table.seats[turn.seat];
  const hand = st.hands[turn.hand];
  const act = basicStrategy(
    {
      cards: hand.cards,
      bet: hand.bet,
      bankroll: st.chips,
      fromSplit: hand.fromSplit,
      splitAces: hand.splitAces,
      splits: st.splitCount,
      rules: table.rules,
    },
    upValueOf(table),
  );
  table.act(turn.seat, turn.hand, act);
  return true;
}

/**
 * 把所有待表态的座位都按"不买保险"处理。
 * 基本策略本来就不买保险，所以自动对局里一律拒绝。
 */
export function declineAllInsurance(table: Table): void {
  if (table.phase !== 'insurance') return;
  for (const s of table.seats) {
    if (!s.inRound || s.insuranceDecided) continue;
    table.decideInsurance(s.seat, false);
  }
}

/** 翻暗牌 + 庄家抽到够 + 结算。phase 已经不是 dealer 时什么都不做。 */
export function playOutDealer(table: Table): void {
  if (table.phase === 'settle' || table.phase === 'waiting' || table.phase === 'betting') return;
  table.revealHole();
  while (table.phase === 'dealer') {
    if (!table.dealerStep()) break;
  }
  if (table.phase === 'dealer') table.finishDealer();
}

/** 一手牌的显示文本，比如 `A♠ K♥ = 21` */
export function handLabel(cards: { s: string; r: string }[]): string {
  const v = handValue(cards as never);
  const alt = v.soft ? v.total - 10 : 0;
  const total = alt > 0 ? `${v.total}/${alt}` : `${v.total}`;
  return `${cards.map((c) => `${c.r}${c.s}`).join(' ')} = ${total}${v.total > 21 ? ' 爆' : ''}`;
}
