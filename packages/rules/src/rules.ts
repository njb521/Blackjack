/**
 * 规则配置、合法动作、庄家策略、结算。
 *
 * 这一层刻意做成纯函数：给定「牌面 + 下注 + 规则」，返回「能不能做 / 赔多少」。
 * 状态机（state.ts）只负责推进回合，不在这里算钱 —— 否则改一个赔率就得读一整个
 * 状态机的代码，而结算恰恰是最容易被算错、也最需要单测覆盖的部分。
 */

import {
  type Card,
  type HandValue,
  cardValue,
  handValue,
  isBlackjack,
  isBust,
  sameRankValue,
} from './cards.ts';

export interface GameRules {
  /** 牌靴副数（2–8）。副数越多，算牌收益越低 */
  decks: number;
  /** 发到这个比例就换靴：0.75 表示用到 75% 时洗牌 */
  penetration: number;
  /** 庄家软 17 要不要牌。false = 软 17 停（S17），亚洲赌桌更常见 */
  dealerHitsSoft17: boolean;
  /** 天然 21 的赔率，常见 1.5（3:2） */
  blackjackPayout: number;
  /** 是否允许加倍 */
  allowDouble: boolean;
  /** 分牌后是否允许加倍（DAS） */
  doubleAfterSplit: boolean;
  /** 最多分几手牌（3 表示最多拆成 4 手） */
  maxSplits: number;
  /** 是否提供投降（拿回一半） */
  allowSurrender: boolean;
  /** 庄家明牌是 A 时是否允许买保险 */
  allowInsurance: boolean;
  /** 分 A 之后每手只补一张，不能继续要牌 */
  splitAcesOneCard: boolean;
  /** 下注下限 / 上限 / 初始筹码 */
  minBet: number;
  maxBet: number;
  startChips: number;
  /** 下注阶段自动开始的秒数（0 = 必须手动开始） */
  betSeconds: number;
}

export const DEFAULT_RULES: GameRules = {
  decks: 6,
  penetration: 0.75,
  dealerHitsSoft17: false,
  blackjackPayout: 1.5,
  allowDouble: true,
  doubleAfterSplit: true,
  maxSplits: 3,
  allowSurrender: false,
  allowInsurance: true,
  splitAcesOneCard: true,
  minBet: 10,
  maxBet: 500,
  startChips: 1000,
  betSeconds: 0,
};

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};

/**
 * 收客户端传来的规则并**逐项夹紧**。
 *
 * 房间规则是房主在界面上改的，但客户端是可以随便发 JSON 的 ——— 不夹的话
 * 有人能把 maxSplits 设成 9999，把牌靴设成 1000 副，服务端内存直接被打爆。
 */
export function sanitizeRules(raw: unknown): GameRules {
  const r = (raw ?? {}) as Record<string, unknown>;
  const bool = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt);
  const paid = Number(r.blackjackPayout ?? 1.5);
  return {
    decks: clampInt(r.decks, 2, 8, 6),
    penetration: Math.min(0.95, Math.max(0.5, Number(r.penetration ?? 0.75) || 0.75)),
    dealerHitsSoft17: bool(r.dealerHitsSoft17, false),
    blackjackPayout: [1.2, 1.5, 2].includes(paid) ? paid : 1.5,
    allowDouble: bool(r.allowDouble, true),
    doubleAfterSplit: bool(r.doubleAfterSplit, true),
    maxSplits: clampInt(r.maxSplits, 0, 3, 3),
    allowSurrender: bool(r.allowSurrender, false),
    allowInsurance: bool(r.allowInsurance, true),
    splitAcesOneCard: bool(r.splitAcesOneCard, true),
    minBet: clampInt(r.minBet, 1, 10_000, 10),
    maxBet: clampInt(r.maxBet, 10, 100_000, 500),
    startChips: clampInt(r.startChips, 100, 1_000_000, 1000),
    betSeconds: clampInt(r.betSeconds, 0, 60, 0),
  };
}

/** 改规则时的文案，房间广播用 */
export function rulesNote(r: GameRules): string {
  const parts = [
    `${r.decks} 副牌`,
    `庄家软 17 ${r.dealerHitsSoft17 ? '要牌' : '停牌'}`,
    `21 点赔 ${r.blackjackPayout === 1.5 ? '3:2' : `${r.blackjackPayout}:1`}`,
    r.allowDouble ? '可加倍' : '不可加倍',
    r.maxSplits > 0 ? `最多分 ${r.maxSplits} 次` : '不可分牌',
  ];
  if (r.allowSurrender) parts.push('可投降');
  if (r.allowInsurance) parts.push('可买保险');
  return parts.join(' · ');
}

// ── 牌面描述 ───────────────────────────────────────────

/**
 * 庄家明牌的点数。10/J/Q/K 一律 10，**A 保留 11**。
 *
 * 不要把 A 也夹成 10：保险判断（明牌是不是 A）和基本策略里"对 A"这一档
 * 都靠这个 11 来区分，夹平之后 A 和 10 就再也分不开了。
 */
export function upValue(c: Card): number {
  return c.r === 'A' ? 11 : Math.min(10, cardValue(c));
}

/**
 * 庄家要不要继续要牌。
 *
 * 规则只有一条：17 点以上停，低于 17 必须要。分歧点全在「软 17」——
 * A+6 是软 17，再要一张至少不会爆，所以有的赌桌要，有的不要。
 */
export function dealerShouldHit(cards: readonly Card[], rules: GameRules): boolean {
  const v: HandValue = handValue(cards);
  if (v.total < 17) return true;
  if (v.total > 17) return false;
  return v.soft && rules.dealerHitsSoft17;
}

// ── 合法动作 ───────────────────────────────────────────

export type HandAction = 'hit' | 'stand' | 'double' | 'split' | 'surrender';

export interface ActionContext {
  cards: readonly Card[];
  bet: number;
  bankroll: number;
  /** 这手牌是不是分牌拆出来的 —— 分牌后的 21 不算天然 21 */
  fromSplit: boolean;
  /** 这手牌是不是被拆分出来的 A（拆 A 后通常只补一张） */
  splitAces: boolean;
  /** 本座已经分过几次 */
  splits: number;
  rules: GameRules;
}

/**
 * 某一手当前能做什么。UI 直接拿这个渲染按钮，服务端用它兜底校验 ——
 * 两边共用一份判断，就不会出现「按钮亮着但点了报错」。
 */
export function legalActions(ctx: ActionContext): HandAction[] {
  const { cards, bet, bankroll, splits, rules } = ctx;
  const v = handValue(cards);
  if (v.total >= 21 || cards.length < 2) return [];

  const out: HandAction[] = ['hit', 'stand'];
  const canAfford = bankroll >= bet;

  // 加倍：只有起手两张牌、且筹码够再加一份时才行
  if (rules.allowDouble && cards.length === 2 && canAfford) {
    if (!ctx.fromSplit || rules.doubleAfterSplit) out.push('double');
  }

  // 分牌：两张牌点数相同、还有拆分额度、筹码够开第二手
  if (
    rules.maxSplits > 0 &&
    cards.length === 2 &&
    splits < rules.maxSplits &&
    sameRankValue(cards[0], cards[1]) &&
    bankroll >= bet
  ) {
    out.push('split');
  }

  // 投降：只看起手两张、且不是分牌出来的
  if (rules.allowSurrender && cards.length === 2 && !ctx.fromSplit) out.push('surrender');

  // 拆 A 后只补一张就停
  if (ctx.splitAces && rules.splitAcesOneCard && cards.length >= 2) return ['stand'];
  return out;
}

// ── 基本策略（AI / 托管用） ─────────────────────────────

/**
 * 21 点的「基本策略」：不记牌、只按「我的牌总点数 + 庄家明牌」查表。
 *
 * 这不是最优解（算牌才算），但它是最容易实现、对普通玩家最像人的策略，
 * 长期期望只比完美打法差 1–2%。AI 座位用它就够了。
 *
 * `up` 是庄家明牌的点数（A 记 11），由调用方从庄家第一张牌算好传进来 ——
 * 这手牌自己的第一张牌跟庄家毫无关系，混用是最容易写出来的 bug。
 *
 * 返回值只用 hit / stand / double / split 四种，不用 surrender ——
 * 投降的收益依赖精确算牌，表里那点边际优势很容易被规则差异吃掉。
 */
export function basicStrategy(ctx: ActionContext, up: number): HandAction {
  const legal = legalActions(ctx);
  if (legal.length === 0) return 'stand';
  /** 想做的动作不合法时（比如筹码不够加倍）退回到次优的 hit */
  const pick = (a: HandAction): HandAction => (legal.includes(a) ? a : 'hit');
  const cards = ctx.cards;

  // 分牌：两张同点先看拆不拆
  if (legal.includes('split')) {
    const rv = cardValue(cards[0]);
    if (rv === 11) return 'split'; // 一对 A 必拆
    if (rv === 8) return 'split'; // 一对 8 必拆
    if (rv === 9) return up >= 2 && up <= 6 || up === 8 || up === 9 ? 'split' : 'stand';
    if (rv === 7) return pick(up <= 7 ? 'split' : 'hit');
    if (rv === 6) return pick(up <= 6 ? 'split' : 'hit');
    if (rv === 4) return pick(up === 5 || up === 6 ? 'split' : 'hit');
    if (rv === 3 || rv === 2) return pick(up <= 7 ? 'split' : 'hit');
    // 一对 10 不拆（20 已经很好），一对 5 也不拆（不如当 10 点加倍）
    if (rv === 10) return 'stand';
    if (rv === 5) return pick(up <= 9 ? 'double' : 'hit');
  }

  const v = handValue(cards);
  const t = v.total;

  // 软牌（手里还有 A 按 11 算）
  if (v.soft) {
    if (t >= 19) return 'stand';
    if (t === 18) return up >= 9 ? pick('hit') : 'stand';
    if (t === 17) return pick(up >= 3 && up <= 6 ? 'double' : 'hit');
    if (t === 15 || t === 16) return pick(up >= 4 && up <= 6 ? 'double' : 'hit');
    if (t === 13 || t === 14) return pick(up >= 5 && up <= 6 ? 'double' : 'hit');
    return pick('hit'); // 软 12 及以下
  }

  // 硬牌
  if (t >= 17) return 'stand';
  if (t >= 13) return up <= 6 ? 'stand' : 'hit';
  if (t === 12) return up >= 4 && up <= 6 ? 'stand' : 'hit';
  if (t === 11) return pick('double');
  if (t === 10) return pick(up <= 9 ? 'double' : 'hit');
  if (t === 9) return pick(up >= 3 && up <= 6 ? 'double' : 'hit');
  return 'hit';
}

// ── 结算 ───────────────────────────────────────────────

export type HandResult = 'blackjack' | 'win' | 'lose' | 'push' | 'bust' | 'surrender';

export interface SettleInput {
  cards: readonly Card[];
  bet: number; // 已经包含加倍后的总额
  fromSplit: boolean;
  surrendered: boolean;
  dealerCards: readonly Card[];
  dealerBlackjack: boolean;
  rules: GameRules;
}

export interface SettleResult {
  result: HandResult;
  /** 净盈亏（可以为负）。押注的返还已经算在里面 */
  delta: number;
}

/**
 * 单手结算。
 *
 * 净盈亏口径：`delta` 是「这手牌打完，口袋里比下注前多了/少了多少」。
 * 赢 = +bet（拿回本金再赚 bet）；21 点 = +bet*1.5；平 = 0；输 = -bet；
 * 投降 = -bet/2。这样调用方只要把 delta 加到筹码上就行，不用记「押了多少」。
 */
export function settleHand(input: SettleInput): SettleResult {
  const { cards, bet, fromSplit, surrendered, dealerCards, dealerBlackjack, rules } = input;
  if (surrendered) return { result: 'surrender', delta: -bet / 2 };

  const playerBJ = isBlackjack(cards) && !fromSplit;
  const dv = handValue(dealerCards).total;
  const pv = handValue(cards).total;

  if (isBust(cards)) return { result: 'bust', delta: -bet };
  // 双方都是天然 21 → 平
  if (playerBJ && dealerBlackjack) return { result: 'push', delta: 0 };
  if (playerBJ) return { result: 'blackjack', delta: bet * rules.blackjackPayout };
  if (dealerBlackjack) return { result: 'lose', delta: -bet };

  const dealerBust = isBust(dealerCards);
  if (dealerBust) return { result: 'win', delta: bet };
  if (pv > dv) return { result: 'win', delta: bet };
  if (pv < dv) return { result: 'lose', delta: -bet };
  return { result: 'push', delta: 0 };
}

/**
 * 保险结算：庄家真的拿到 21 点，保险赔 2:1（净赚 2 倍保险金）。
 *
 * 注意保险是**独立**于主押注的一笔钱，不参与上面的比较。
 * 所以「玩家 21 点 + 庄家 21 点」时：主注平、保险赢 —— 这正是买保险的目的。
 */
export function settleInsurance(insurance: number, dealerBlackjack: boolean): number {
  if (insurance <= 0) return 0;
  return dealerBlackjack ? insurance * 2 : -insurance;
}

export const RESULT_TEXT: Readonly<Record<HandResult, string>> = {
  blackjack: '21 点',
  win: '赢',
  lose: '输',
  push: '和局',
  bust: '爆牌',
  surrender: '投降',
};
