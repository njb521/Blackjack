/**
 * 视图契约。与服务端 packages/server/src/view.ts 保持一致 ——
 * 这是客户端与服务端之间唯一的消息形状（服务端推 view / 客户端发意图）。
 */

import type { Card, GameRules, HandAction, HandResult, Phase } from '@ershiyi/rules';

export type { Card, GameRules, HandAction, HandResult, Phase };

export interface HandView {
  cards: Card[];
  bet: number;
  total: number;
  soft: boolean;
  bust: boolean;
  doubled: boolean;
  surrendered: boolean;
  done: boolean;
  result: HandResult | null;
  delta: number | null;
  actions: HandAction[];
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
  inRound: boolean;
  insurance: number;
  insuranceDelta: number | null;
  roundDelta: number;
  hands: HandView[];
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

export interface View {
  phase: Phase;
  you: number;
  roomCode: string;
  round: number;
  rules: GameRules;
  rulesNote: string;
  dealerCards: Card[];
  dealerTotal: number;
  holeHidden: boolean;
  seats: SeatView[];
  turn: { seat: number; hand: number } | null;
  myActions: HandAction[];
  canBet: boolean;
  canDeal: boolean;
  canNext: boolean;
  canInsurance: boolean;
  shoeLeft: number;
  shoeChanged: boolean;
  lastRound: RoundView | null;
  log: LogEntry[];
  emptySeats: number;
  /** 这张桌子一共几个座位（2 = 单挑，4 = 标准） */
  maxSeats: number;
  brokeSeats: number[];
  hostSeat: number;
  isHost: boolean;
}

/** 动作的中文名（按钮与日志共用一套说法，避免两处不一致） */
export const ACTION_TEXT: Readonly<Record<HandAction, string>> = {
  hit: '要牌',
  stand: '停牌',
  double: '加倍',
  split: '分牌',
  surrender: '投降',
};

export const RESULT_TEXT: Readonly<Record<string, string>> = {
  blackjack: '21 点！',
  win: '赢',
  lose: '输',
  push: '和局',
  bust: '爆牌',
  surrender: '投降',
};

export const PHASE_TEXT: Readonly<Record<Phase, string>> = {
  waiting: '等待入座',
  betting: '下注中',
  dealing: '发牌',
  insurance: '买保险',
  playing: '出牌中',
  dealer: '庄家回合',
  settle: '本局结算',
};

export const CHIP_STEPS = [10, 25, 50, 100, 250, 500] as const;

export function signed(n: number): string {
  return n > 0 ? `+${n}` : `${n}`;
}
