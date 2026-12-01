/**
 * 把服务端的完整状态切一份「这个座位能看到的」出去。
 *
 * 21 点的信息隐蔽只有一处：**庄家的暗牌**。其余全是公开信息。
 * 所以 buildView 的核心就是——除了 settle 阶段，暗牌一律不出服务端。
 * 这不是 UI 层的"我先藏起来"，而是真的不发送：前端再怎么翻 DevTools 也看不到。
 */

import {
  type Card,
  type GameRules,
  type HandAction,
  type HandResult,
  type Phase,
  type Table,
  handValue,
  isBust,
  rulesNote,
} from '@ershiyi/rules';

export interface HandView {
  cards: Card[];
  bet: number;
  /** 点数与是否软牌 —— 玩家自己的手牌可以看，方便判断要不要要牌 */
  total: number;
  soft: boolean;
  bust: boolean;
  doubled: boolean;
  surrendered: boolean;
  done: boolean;
  result: HandResult | null;
  delta: number | null;
  /** 这手现在能做什么（只有轮到自己时非空） */
  actions: HandAction[];
  /** 是不是当前该操作的那手 */
  active: boolean;
}

export interface SeatView {
  seat: number;
  name: string;
  bot: boolean;
  connected: boolean;
  chips: number;
  bet: number;
  ready: boolean;
  /** 座位是否参与了本轮 */
  inRound: boolean;
  insurance: number;
  insuranceDelta: number | null;
  /** 本轮净盈亏（未结算时是 0） */
  roundDelta: number;
  hands: HandView[];
}

export interface View {
  phase: Phase;
  you: number;
  roomCode: string;
  round: number;
  rules: GameRules;
  rulesNote: string;
  /** 庄家的牌。暗牌未翻开时只有一张 */
  dealerCards: Card[];
  dealerTotal: number;
  holeHidden: boolean;
  seats: SeatView[];
  /** 该谁操作 */
  turn: { seat: number; hand: number } | null;
  /** 轮到「我」操作时，本手能做的动作 */
  myActions: HandAction[];
  /** 现在能不能下注 / 准备 / 开始 */
  canBet: boolean;
  canDeal: boolean;
  canNext: boolean;
  canInsurance: boolean;
  shoeLeft: number;
  shoeChanged: boolean;
  /** 结算阶段的完整结果（含庄家暗牌） */
  lastRound: RoundView | null;
  /** 房间事件流（聊天、系统消息） */
  log: LogEntry[];
  /** 空座数量，用于渲染"AI 补位"按钮 */
  emptySeats: number;
  /** 这张桌子一共几个座位（2 = 单挑，4 = 标准），前端按它排格子 */
  maxSeats: number;
  /** 破产的人（筹码不够最小注） */
  brokeSeats: number[];
  /** 房主座位（只有房主能改规则 / 叫 AI / 结束牌桌） */
  hostSeat: number;
  isHost: boolean;
}

export interface RoundView {
  round: number;
  dealerCards: Card[];
  dealerTotal: number;
  dealerBlackjack: boolean;
  seats: Array<{
    seat: number;
    name: string;
    delta: number;
    chips: number;
    hands: Array<{ cards: Card[]; bet: number; result: HandResult | null; delta: number | null }>;
  }>;
}

export interface LogEntry {
  seq: number;
  kind: 'system' | 'chat' | 'result';
  seat: number;
  name: string;
  text: string;
}

/**
 * 生成某个座位的视图。
 *
 * `seat` 传 -1 表示旁观者：能看到所有公开信息，但不带任何私有动作。
 */
export function buildView(
  table: Table,
  seat: number,
  roomCode: string,
  extra: { log: LogEntry[]; shoeLeft: number; hostSeat?: number },
): View {
  const turn = table.turn();
  const hideHole = table.holeHidden;

  // 庄家牌：暗牌未翻时只给第一张
  const dealerCards = hideHole && table.dealerCards.length > 1 ? [table.dealerCards[0]] : table.dealerCards;
  const dealerTotal = hideHole
    ? handValue([table.dealerCards[0] ?? { s: 'S', r: '2' }]).total
    : handValue(table.dealerCards).total;

  const seats: SeatView[] = table.seats
    .filter((s) => s.name !== null)
    .map((s) => ({
      seat: s.seat,
      name: s.name as string,
      bot: s.bot,
      connected: s.connected,
      chips: s.chips,
      bet: s.bet,
      ready: s.ready,
      inRound: s.inRound,
      insurance: s.insurance,
      insuranceDelta: s.insuranceDelta,
      roundDelta: s.inRound ? 0 : s.roundDelta,
      hands: s.hands.map((h, i) => {
        const v = handValue(h.cards);
        return {
          cards: h.cards,
          bet: h.bet,
          total: v.total,
          soft: v.soft,
          bust: isBust(h.cards),
          doubled: h.doubled,
          surrendered: h.surrendered,
          done: h.done,
          result: h.result,
          delta: h.delta,
          actions: turn && turn.seat === s.seat && turn.hand === i ? table.legalFor(s.seat, i) : [],
          active: !!turn && turn.seat === s.seat && turn.hand === i,
        };
      }),
    }));

  const myActions =
    turn && turn.seat === seat ? table.legalFor(seat, turn.hand) : [];

  // 结算后才把完整结果（含暗牌）发出去
  const lastRound: RoundView | null =
    table.phase === 'settle' && table.lastRound
      ? {
          round: table.lastRound.round,
          dealerCards: table.lastRound.dealerCards,
          dealerTotal: table.lastRound.dealerTotal,
          dealerBlackjack: table.lastRound.dealerBlackjack,
          seats: table.lastRound.seats.map((s) => ({
            seat: s.seat,
            name: s.name,
            delta: s.delta,
            chips: s.chips,
            hands: s.hands.map((h) => ({
              cards: h.cards,
              bet: h.bet,
              result: h.result,
              delta: h.delta,
            })),
          })),
        }
      : null;

  const me = table.seats[seat];
  const canInsurance =
    table.phase === 'insurance' &&
    !!me &&
    me.inRound &&
    !me.insuranceDecided &&
    me.hands[0] !== undefined;

  return {
    phase: table.phase,
    you: seat,
    roomCode,
    round: table.round,
    rules: table.rules,
    rulesNote: rulesNote(table.rules),
    dealerCards,
    dealerTotal,
    holeHidden: hideHole,
    seats,
    turn,
    myActions,
    canBet: table.phase === 'betting' && !!me && me.name !== null,
    canDeal: table.canDeal(),
    canNext: table.phase === 'settle',
    canInsurance,
    shoeLeft: extra.shoeLeft,
    shoeChanged: table.shoeChanged,
    lastRound,
    log: extra.log,
    emptySeats: table.seats.filter((s) => s.name === null).length,
    maxSeats: table.maxSeats,
    brokeSeats: table.brokePlayers().map((s) => s.seat),
    hostSeat: extra.hostSeat ?? 0,
    isHost: seat === (extra.hostSeat ?? 0),
  };
}
