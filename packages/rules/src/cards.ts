/**
 * 牌、牌靴、点数计算。整个包的最底层，不依赖任何东西。
 *
 * 21 点跟跑牌类游戏最大的不同：**牌的点数只有 10 和 1 两种取值**，
 * 没有"3 比 K 大"这种顺序反转，也没有花色大小。唯一有点绕的是 A ——
 * 它可以当 11（软）也可以当 1（硬），一手牌只能挑一个不那么容易爆的算法。
 */

export type Suit = 'S' | 'H' | 'C' | 'D';
export type Rank = 'A' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K';

export interface Card {
  readonly s: Suit;
  readonly r: Rank;
}

export const SUITS: readonly Suit[] = ['S', 'H', 'C', 'D'];
export const RANKS: readonly Rank[] = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export const SUIT_CHAR: Readonly<Record<Suit, string>> = { S: '♠', H: '♥', C: '♣', D: '♦' };

export const isRedSuit = (s: Suit): boolean => s === 'H' || s === 'D';

/**
 * 牌面点数。A 先按 11 算，handValue 里再决定降不降。
 */
export const RANK_VALUE: Readonly<Record<Rank, number>> = {
  A: 11,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  '10': 10,
  J: 10,
  Q: 10,
  K: 10,
};

export function cardValue(c: Card): number {
  return RANK_VALUE[c.r];
}

export interface HandValue {
  /** 最优算法下的总点数（≤21；爆了就是 >21 的真实值） */
  readonly total: number;
  /** 还有一张 A 按 11 算 —— 也就是"软牌"，此时再要一张不会立刻爆 */
  readonly soft: boolean;
  /** 手里的 A 数量（判断软硬与拆分用） */
  readonly aces: number;
}

/**
 * 点数。A 先全按 11 算，超了就把 A 一张一张降成 1。
 *
 * 注意 `soft` 的口径：只要**还有一张 A 按 11 算**就是软牌。
 * 所以 soft 17 = A+6，而 10+7 是硬 17 —— 前者还能再要一张不爆，后者要了就死。
 */
export function handValue(cards: readonly Card[]): HandValue {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    total += RANK_VALUE[c.r];
    if (c.r === 'A') aces++;
  }
  let softAces = aces;
  while (total > 21 && softAces > 0) {
    total -= 10;
    softAces--;
  }
  return { total, soft: softAces > 0, aces };
}

/** 两张牌凑成 21 —— 只有天然 21 才按 3:2 赔，三张以上凑的 21 只算普通赢 */
export function isBlackjack(cards: readonly Card[]): boolean {
  return cards.length === 2 && handValue(cards).total === 21;
}

export function isBust(cards: readonly Card[]): boolean {
  return handValue(cards).total > 21;
}

export function cardLabel(c: Card): string {
  return `${SUIT_CHAR[c.s]}${c.r}`;
}

/** 线上传牌的紧凑编码：`SA` = 黑桃 A，`H10` = 红桃 10 */
export function cardCode(c: Card): string {
  return `${c.s}${c.r}`;
}

export function parseCard(code: string): Card {
  const m = /^([SHCD])(10|[2-9AJQK])$/.exec(String(code ?? '').trim().toUpperCase());
  if (!m) throw new Error(`牌面格式错误：${code}`);
  return { s: m[1] as Suit, r: m[2] as Rank };
}

export function sameCard(a: Card, b: Card): boolean {
  return a.s === b.s && a.r === b.r;
}

/** 两张牌点数相同（10/J/Q/K 视为同一档）—— 这是能不能拆牌的唯一条件 */
export function sameRankValue(a: Card, b: Card): boolean {
  return RANK_VALUE[a.r] === RANK_VALUE[b.r];
}

export function cardText(cards: readonly Card[]): string {
  return cards.map(cardLabel).join(' ');
}

// ── 随机与牌靴 ─────────────────────────────────────────

/**
 * 可复现的伪随机数。牌局种子会入库，测试与回放都靠它。
 * mulberry32：32 位状态，够快够均匀，实现只有几行。
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

export function newDeck(): Card[] {
  const out: Card[] = [];
  for (const s of SUITS) for (const r of RANKS) out.push({ s, r });
  return out;
}

/**
 * 牌靴（shoe）。
 *
 * 真实赌场很少一副牌洗一次，而是六七副混在一起、发到剩 1/4 左右重新洗 ——
 * 这样玩家的"算牌"就没有那么大的收益。这里照做：`decks` 决定副数，
 * `penetration` 决定发到多少比例就换靴（见 rules.ts）。
 *
 * `cards` 是个栈：**最后一张是下一张要发的**。这样抽牌是 O(1) 的 pop。
 */
export interface Shoe {
  readonly decks: number;
  cards: Card[];
  /** 本靴已经发出去多少张（换靴判断用；不随洗牌清零就错了，所以洗牌时归零） */
  dealt: number;
}

export function createShoe(decks: number, rng: () => number): Shoe {
  const all: Card[] = [];
  for (let i = 0; i < decks; i++) all.push(...newDeck());
  return { decks, cards: shuffle(all, rng), dealt: 0 };
}

export function draw(shoe: Shoe, n = 1): Card[] {
  const out: Card[] = [];
  for (let i = 0; i < n; i++) {
    const c = shoe.cards.pop();
    if (!c) throw new Error('牌靴空了：牌局状态异常');
    out.push(c);
    shoe.dealt++;
  }
  return out;
}

export function shoeTotal(shoe: Shoe): number {
  return shoe.decks * 52;
}

export function shoeLeft(shoe: Shoe): number {
  return shoe.cards.length;
}

/** 已经发掉的比例（0..1） */
export function shoeUsedRatio(shoe: Shoe): number {
  const total = shoeTotal(shoe);
  return total === 0 ? 0 : 1 - shoe.cards.length / total;
}

/**
 * 从一份**指定的**牌面建靴，专供测试与回放。
 *
 * 参数按"发牌顺序"给（第一张先发），内部反转成栈序 —— 否则每个测试都要自己
 * 倒着写牌，写错一次就开始怀疑是规则引擎的问题。
 */
export function shoeFrom(cards: readonly Card[], decks = 1): Shoe {
  return { decks, cards: [...cards].reverse(), dealt: 0 };
}

/** 便捷写法：`c('SA')` → 黑桃 A */
export function c(code: string): Card {
  return parseCard(code);
}
