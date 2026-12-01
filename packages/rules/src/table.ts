/**
 * 牌桌状态机。
 *
 * 设计上的三条硬规矩：
 *  1. **不碰 I/O**。没有计时器、没有网络，随机源在构造时注入。
 *     于是整个回合流程可以在 node:test 里用固定牌靴跑几千次，而不是靠人肉点页面。
 *  2. **所有变更走方法**。外部只能调 sit / setBet / deal / act / dealerStep / nextRound，
 *     没有别的入口能改 state —— 否则服务端和测试各改一半，状态就再也对不上。
 *  3. **筹码在押下时扣、结算时连本带利加回**。这样结算出来的 delta 永远是「净盈亏」，
 *     加倍、分牌、保险都不需要额外的记账分支。
 */

import {
  type Card,
  type Shoe,
  createShoe,
  draw,
  handValue,
  isBlackjack,
  shoeUsedRatio,
} from './cards.ts';
import {
  type GameRules,
  type HandAction,
  type HandResult,
  legalActions,
  settleHand,
  settleInsurance,
  upValue,
} from './rules.ts';

export type Phase = 'waiting' | 'betting' | 'dealing' | 'insurance' | 'playing' | 'dealer' | 'settle';

/** 标准桌的座位数（单挑桌是 2，见 TableOptions.maxSeats） */
export const MAX_SEATS = 4;
/** 单挑桌的座位数 */
export const DUEL_SEATS = 2;
/** 落座数允许的范围 */
export const MIN_SEATS = 1;

export interface HandState {
  cards: Card[];
  /** 当前押在这手上的总额（加倍后翻倍） */
  bet: number;
  doubled: boolean;
  surrendered: boolean;
  /** 由分牌拆出来的（这种 21 不算天然 21，只按 1:1 赔） */
  fromSplit: boolean;
  /** 拆出来的是 A */
  splitAces: boolean;
  done: boolean;
  result: HandResult | null;
  /** 净盈亏，结算后才有 */
  delta: number | null;
}

export interface SeatState {
  seat: number;
  /** null = 空座 */
  name: string | null;
  bot: boolean;
  connected: boolean;
  chips: number;
  ready: boolean;
  /** 本轮押注上限内的下注额；0 表示这轮观望 */
  bet: number;
  hands: HandState[];
  insurance: number;
  insuranceDelta: number | null;
  /** 本轮净盈亏（含保险） */
  roundDelta: number;
  inRound: boolean;
  splitCount: number;
  insuranceDecided: boolean;
}

export interface SeatSummary {
  seat: number;
  name: string;
  delta: number;
  chips: number;
  bet: number;
  insurance: number;
  insuranceDelta: number | null;
  hands: Array<{ cards: Card[]; bet: number; result: HandResult | null; delta: number | null }>;
}

export interface RoundSummary {
  round: number;
  dealerCards: Card[];
  dealerTotal: number;
  dealerBlackjack: boolean;
  seats: SeatSummary[];
}

export interface TableOptions {
  rules: GameRules;
  rng: () => number;
  /**
   * 桌上几个座位：标准桌 4，单挑桌 2。
   *
   * 刻意不放进 GameRules —— 座位数在开局后就固定了，而规则是房主随时能改的；
   * 放进 rules 就意味着"改规则时座位数也可能变"，那排座位数组得跟着重建，
   * 牌局中途一改整个状态就散了。它是建桌属性，不是房规。
   */
  maxSeats?: number;
}

/** 座位数夹到合法范围：至少 1 个能坐人的位子，最多标准桌 */
export function clampSeats(v: unknown): number {
  // null / undefined / 空串 是"没传"，不是"要 0 个座位" —— 走默认 4 座。
  // Number(null) === 0、Number('') === 0，不拦住的话建桌参数一漏就变成 1 座。
  if (v === null || v === undefined || v === '') return MAX_SEATS;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return MAX_SEATS;
  return Math.min(MAX_SEATS, Math.max(MIN_SEATS, n));
}

function freshHand(bet: number): HandState {
  return {
    cards: [],
    bet,
    doubled: false,
    surrendered: false,
    fromSplit: false,
    splitAces: false,
    done: false,
    result: null,
    delta: null,
  };
}

function freshSeat(i: number): SeatState {
  return {
    seat: i,
    name: null,
    bot: false,
    connected: false,
    chips: 0,
    ready: false,
    bet: 0,
    hands: [],
    insurance: 0,
    insuranceDelta: null,
    roundDelta: 0,
    inRound: false,
    splitCount: 0,
    insuranceDecided: false,
  };
}

export class Table {
  readonly rules: GameRules;
  private readonly rng: () => number;
  /** 这张桌子有几个座位（2 = 单挑，4 = 标准） */
  readonly maxSeats: number;
  shoe: Shoe;

  phase: Phase = 'waiting';
  round = 0;
  seats: SeatState[];
  dealerCards: Card[] = [];
  /** 庄家暗牌是否还盖着（UI 用；安全上服务端不会把暗牌发给客户端） */
  holeHidden = false;
  /** 本靴是否刚换过牌（UI 提示"已重新洗牌"） */
  shoeChanged = false;
  lastRound: RoundSummary | null = null;

  constructor(opts: TableOptions) {
    this.rules = opts.rules;
    this.rng = opts.rng;
    this.maxSeats = clampSeats(opts.maxSeats);
    this.seats = Array.from({ length: this.maxSeats }, (_, i) => freshSeat(i));
    this.shoe = createShoe(this.rules.decks, this.rng);
  }

  // ── 座位 ────────────────────────────────────────────

  occupied(): SeatState[] {
    return this.seats.filter((s) => s.name !== null);
  }

  /** 有人的座位按座位号升序 —— 出牌顺序就是它 */
  seated(): SeatState[] {
    return this.seats.filter((s) => s.name !== null);
  }

  freeSeat(): number | null {
    const s = this.seats.find((x) => x.name === null);
    return s ? s.seat : null;
  }

  sit(seat: number, name: string, chips = this.rules.startChips, bot = false): void {
    const s = this.seats[seat];
    if (!s) throw new Error(`座位 ${seat} 超出范围`);
    if (s.name !== null) throw new Error('这个座位已经有人了');
    s.name = name;
    s.chips = chips;
    s.bot = bot;
    s.connected = !bot;
    s.ready = false;
    s.bet = 0;
    s.inRound = false;
    if (this.phase === 'waiting') this.phase = 'betting';
  }

  vacate(seat: number): void {
    if (this.phase !== 'betting' && this.phase !== 'settle' && this.phase !== 'waiting') {
      throw new Error('牌局进行中不能离座');
    }
    this.seats[seat] = freshSeat(seat);
    if (this.occupied().length === 0) {
      this.phase = 'waiting';
      this.lastRound = null;
    }
  }

  /** 筹码变动只走这里，方便以后加流水 */
  addChips(seat: number, delta: number): void {
    this.seats[seat].chips += delta;
  }

  // ── 下注阶段 ────────────────────────────────────────

  setBet(seat: number, amount: number): void {
    if (this.phase !== 'betting') throw new Error('现在不是下注阶段');
    const s = this.seats[seat];
    if (s.name === null) throw new Error('这个座位没人');

    const want = Math.floor(Number(amount));
    if (!Number.isFinite(want) || want < 0) throw new Error('下注额不合法');
    if (want > 0 && want < this.rules.minBet) throw new Error(`最少下注 ${this.rules.minBet}`);
    if (want > this.rules.maxBet) throw new Error(`最多下注 ${this.rules.maxBet}`);

    // 校验用「口袋里的 + 上一把押出去的」，因为上一次的注还没结算
    const available = s.chips + s.bet;
    if (want > available) throw new Error(`筹码不够（可用 ${available}）`);

    // 验过再动账：先把上次押的退回来，再押新的 —— 反复改注不会把筹码扣光
    s.chips = available - want;
    s.bet = want;
    if (want === 0) s.ready = false;
  }

  readyUp(seat: number, ready = true): void {
    if (this.phase !== 'betting') throw new Error('现在不能准备');
    const s = this.seats[seat];
    if (s.name === null) throw new Error('这个座位没人');
    // 没下注也算准备 —— 就是这轮观望
    s.ready = ready;
  }

  /** 所有在座的人都准备好了（下注或观望）才能开局 */
  canDeal(): boolean {
    if (this.phase !== 'betting') return false;
    const people = this.seated();
    if (people.length === 0) return false;
    if (!people.every((s) => s.ready)) return false;
    return people.some((s) => s.bet > 0);
  }

  // ── 发牌 ────────────────────────────────────────────

  /**
   * 只保证「这一轮够发」。
   *
   * 按穿透率换靴**不在这里做** —— 那要在一轮结束后判断（见 nextRound），
   * 否则打到一半换靴会出现「这一轮用了两副牌」的诡异情况，测试也没法注入固定牌。
   */
  private needShoe(cards: number): void {
    if (this.shoe.cards.length < cards) {
      this.shoe = createShoe(this.rules.decks, this.rng);
      this.shoeChanged = true;
    }
  }

  /**
   * 开始一轮。发牌顺序按真实赌桌来：先每人一张，再每人一张，庄家一张明一张暗。
   * 这个顺序不是装饰 —— 它是玩家看牌节奏的来源，也影响"庄家 A 买保险"的时机。
   */
  deal(): void {
    if (!this.canDeal()) throw new Error('还开不了局');
    const people = this.seated().filter((s) => s.ready);
    // 每人两张 + 庄家一明一暗
    this.needShoe(people.length * 2 + 2);

    this.round += 1;
    this.lastRound = null;
    this.dealerCards = [];
    this.holeHidden = true;

    for (const s of this.seats) {
      s.hands = [];
      s.insurance = 0;
      s.insuranceDelta = null;
      s.roundDelta = 0;
      s.splitCount = 0;
      s.insuranceDecided = false;
      // 点了准备但没下注的人 = 这轮观望：不发牌、不参与结算
      s.inRound = s.name !== null && s.ready && s.bet > 0;
      if (s.inRound) {
        const hand = freshHand(s.bet);
        hand.cards = [];
        s.hands = [hand];
      } else {
        s.bet = 0;
      }
    }

    // 第一轮：每个玩家一张
    for (const s of this.seats) if (s.inRound) s.hands[0].cards.push(...draw(this.shoe, 1));
    // 庄家明牌
    this.dealerCards.push(...draw(this.shoe, 1));
    // 第二轮：每个玩家一张
    for (const s of this.seats) if (s.inRound) s.hands[0].cards.push(...draw(this.shoe, 1));
    // 庄家暗牌
    this.dealerCards.push(...draw(this.shoe, 1));

    // 天然 21 直接停手
    for (const s of this.seats) {
      if (!s.inRound) continue;
      for (const h of s.hands) {
        if (isBlackjack(h.cards)) h.done = true;
      }
    }

    this.phase = 'dealing';
    const anyInsurance = this.rules.allowInsurance && this.dealerUp() === 11 && this.pending().length > 0;
    if (anyInsurance) {
      this.phase = 'insurance';
    } else {
      this.enterPlaying();
    }
  }

  /** 庄家明牌点数（A 记 11） */
  dealerUp(): number {
    return this.dealerCards.length ? upValue(this.dealerCards[0]) : 0;
  }

  private enterPlaying(): void {
    const p = this.pending();
    if (p.length === 0) this.phase = 'dealer';
    else this.phase = 'playing';
  }

  /** 还没打完的（座位, 手）按座位号、手牌序排列 —— 这就是出牌顺序 */
  private pending(): Array<{ seat: number; hand: number }> {
    const out: Array<{ seat: number; hand: number }> = [];
    for (const s of this.seats) {
      if (!s.inRound) continue;
      s.hands.forEach((h, i) => {
        if (!h.done) out.push({ seat: s.seat, hand: i });
      });
    }
    return out;
  }

  /** 当前该谁动：`{seat, hand}`，没有则为 null */
  turn(): { seat: number; hand: number } | null {
    if (this.phase !== 'playing') return null;
    return this.pending()[0] ?? null;
  }

  seatInRound(seat: number): boolean {
    return this.seats[seat]?.inRound === true;
  }

  // ── 保险 ────────────────────────────────────────────

  /**
   * 买保险（最多一半注）。保险是独立的一注，跟主注的输赢分开算。
   */
  decideInsurance(seat: number, take: boolean): void {
    if (this.phase !== 'insurance') throw new Error('现在不能买保险');
    const s = this.seats[seat];
    if (!s.inRound || s.insuranceDecided) throw new Error('这一注不能买保险');
    s.insuranceDecided = true;
    if (take) {
      const max = Math.floor(s.hands[0].bet / 2);
      if (max <= 0) return;
      if (s.chips < max) throw new Error('筹码不够买保险');
      s.chips -= max;
      s.insurance = max;
    }
    if (this.seats.every((x) => !x.inRound || x.insuranceDecided)) this.resolveInsurance();
  }

  /** 所有人都表完态 → 翻暗牌看庄家是不是天然 21 */
  private resolveInsurance(): void {
    const dealerBJ = isBlackjack(this.dealerCards);
    if (dealerBJ) {
      this.holeHidden = false;
      this.settleAll();
      return;
    }
    for (const s of this.seats) {
      if (!s.inRound || s.insurance <= 0) continue;
      // 没中：保险金收走（下注时已扣，这里不用再动账），记一笔亏损
      s.insuranceDelta = -s.insurance;
      s.roundDelta += s.insuranceDelta;
    }
    this.enterPlaying();
  }

  // ── 玩家动作 ────────────────────────────────────────

  legalFor(seat: number, hand: number): HandAction[] {
    const s = this.seats[seat];
    if (!s || !s.inRound || !s.hands[hand]) return [];
    const h = s.hands[hand];
    return legalActions({
      cards: h.cards,
      bet: h.bet,
      bankroll: s.chips,
      fromSplit: h.fromSplit,
      splitAces: h.splitAces,
      splits: s.splitCount,
      rules: this.rules,
    });
  }

  act(seat: number, hand: number, action: HandAction): void {
    if (this.phase !== 'playing') throw new Error('现在不能操作');
    const t = this.turn();
    if (!t || t.seat !== seat || t.hand !== hand) throw new Error('还没轮到你');
    if (!this.legalFor(seat, hand).includes(action)) throw new Error('这个动作现在不合法');

    const s = this.seats[seat];
    const h = s.hands[hand];

    switch (action) {
      case 'hit': {
        h.cards.push(...draw(this.shoe, 1));
        const v = handValue(h.cards);
        if (v.total >= 21) h.done = true;
        break;
      }
      case 'stand':
        h.done = true;
        break;
      case 'double': {
        if (s.chips < h.bet) throw new Error('筹码不够加倍');
        s.chips -= h.bet;
        h.bet *= 2;
        h.doubled = true;
        h.cards.push(...draw(this.shoe, 1));
        h.done = true;
        break;
      }
      case 'surrender':
        h.surrendered = true;
        h.done = true;
        break;
      case 'split': {
        const [c0, c1] = h.cards;
        s.chips -= h.bet;
        const isAces = c0.r === 'A';
        const left: HandState = {
          ...freshHand(h.bet),
          cards: [c0],
          fromSplit: true,
          splitAces: isAces,
        };
        const right: HandState = {
          ...freshHand(h.bet),
          cards: [c1],
          fromSplit: true,
          splitAces: isAces,
        };
        s.hands.splice(hand, 1, left, right);
        s.splitCount += 1;
        // 拆完各补一张
        left.cards.push(...draw(this.shoe, 1));
        right.cards.push(...draw(this.shoe, 1));
        if (isAces && this.rules.splitAcesOneCard) {
          left.done = true;
          right.done = true;
        } else {
          if (handValue(left.cards).total === 21) left.done = true;
          if (handValue(right.cards).total === 21) right.done = true;
        }
        break;
      }
    }

    this.enterPlaying();
  }

  // ── 庄家 ────────────────────────────────────────────

  /** 翻暗牌，进入庄家回合 */
  revealHole(): void {
    this.holeHidden = false;
  }

  /**
   * 庄家抽一张。返回 false 表示不用再抽了（房间据此决定何时结算）。
   * 全员爆牌时庄家只翻牌不再抽 —— 免得"玩家都爆了庄家还在要牌"的怪画面。
   */
  dealerStep(): boolean {
    if (this.phase !== 'dealer') return false;
    this.holeHidden = false;
    const anyAlive = this.seats.some(
      (s) => s.inRound && s.hands.some((h) => !h.surrendered && handValue(h.cards).total <= 21),
    );
    if (!anyAlive) return false;
    if (this.dealerNeedsHit()) {
      this.dealerCards.push(...draw(this.shoe, 1));
      return true;
    }
    return false;
  }

  private dealerNeedsHit(): boolean {
    const v = handValue(this.dealerCards);
    if (v.total < 17) return true;
    if (v.total > 17) return false;
    return v.soft && this.rules.dealerHitsSoft17;
  }

  // ── 结算 ────────────────────────────────────────────

  private settleAll(): void {
    const dealerBJ = isBlackjack(this.dealerCards);
    const seatsOut: SeatSummary[] = [];

    for (const s of this.seats) {
      if (!s.inRound) continue;
      let delta = s.roundDelta;

      // 保险：中了要连本带利，没中则本金已经在下注时扣掉了
      if (s.insurance > 0 && dealerBJ) {
        const insDelta = settleInsurance(s.insurance, true);
        s.chips += s.insurance + insDelta;
        s.insuranceDelta = insDelta;
        delta += insDelta;
      }

      for (const h of s.hands) {
        const r = settleHand({
          cards: h.cards,
          bet: h.bet,
          fromSplit: h.fromSplit,
          surrendered: h.surrendered,
          dealerCards: this.dealerCards,
          dealerBlackjack: dealerBJ,
          rules: this.rules,
        });
        h.result = r.result;
        h.delta = r.delta;
        // 押注在 setBet/double 时已经扣了，这里把「本金 + 净盈亏」一起还回去
        s.chips += h.bet + r.delta;
        delta += r.delta;
      }

      s.roundDelta = delta;
      seatsOut.push({
        seat: s.seat,
        name: s.name ?? '',
        delta,
        chips: s.chips,
        bet: s.bet,
        insurance: s.insurance,
        insuranceDelta: s.insuranceDelta,
        hands: s.hands.map((h) => ({
          cards: [...h.cards],
          bet: h.bet,
          result: h.result,
          delta: h.delta,
        })),
      });
    }

    this.lastRound = {
      round: this.round,
      dealerCards: [...this.dealerCards],
      dealerTotal: handValue(this.dealerCards).total,
      dealerBlackjack: dealerBJ,
      seats: seatsOut,
    };
    this.phase = 'settle';
    this.holeHidden = false;
  }

  /** 庄家回合结束（或全员爆牌）后调用。重复调用是安全的。 */
  finishDealer(): void {
    // 全员爆牌 / 庄家天然 21 时，dealerStep() 会直接结算掉，
    // 调用方（房间的定时器、CLI 的收尾）往往不知道，所以这里要能容忍重复调用。
    if (this.phase === 'settle') return;
    if (this.phase !== 'dealer') throw new Error('还没到庄家回合');
    this.holeHidden = false;
    this.settleAll();
  }

  // ── 下一轮 ──────────────────────────────────────────

  nextRound(): void {
    if (this.phase !== 'settle') throw new Error('这一轮还没结算');
    for (const s of this.seats) {
      s.ready = false;
      s.bet = 0;
      s.inRound = false;
      s.hands = [];
      s.insurance = 0;
      s.insuranceDelta = null;
      s.roundDelta = 0;
      s.splitCount = 0;
    }
    this.dealerCards = [];
    this.holeHidden = false;
    this.phase = this.seated().length > 0 ? 'betting' : 'waiting';
    // 换靴判断放在这里：一轮打完、没人正打到一半的时候
    this.shoeChanged = shoeUsedRatio(this.shoe) >= this.rules.penetration;
    if (this.shoeChanged) this.shoe = createShoe(this.rules.decks, this.rng);
  }

  /** 破产的人还能坐着观望（筹码可以下轮由房主补，或直接换人） */
  brokePlayers(): SeatState[] {
    return this.seated().filter((s) => s.chips < this.rules.minBet);
  }
}
