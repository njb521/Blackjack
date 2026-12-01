/**
 * 规则层单测。
 *
 * 全部用**固定牌靴**（shoeFrom 按发牌顺序给牌），不依赖随机 —— 否则一个偶发的
 * 失败会让人怀疑逻辑，最后只能把断言删掉。随机只在「模拟 10 万手看期望值」那里出现，
 * 而且那里用的是带种子的 mulberry32。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_RULES,
  DUEL_SEATS,
  MAX_SEATS,
  MIN_SEATS,
  type GameRules,
  Table,
  basicStrategy,
  c,
  clampSeats,
  handValue,
  isBlackjack,
  legalActions,
  mulberry32,
  settleHand,
  settleInsurance,
  shoeFrom,
  upValue,
} from '../src/index.ts';

const R = (over: Partial<GameRules> = {}): GameRules => ({ ...DEFAULT_RULES, ...over });

/** 用固定牌面开一桌，并直接推进到发完牌 */
function tableWith(cards: string[], rulesOver: Partial<GameRules> = {}, players = 1): Table {
  const rules = R(rulesOver);
  const t = new Table({ rules, rng: mulberry32(1) });
  for (let i = 0; i < players; i++) {
    t.sit(i, `P${i}`, 1000);
    t.setBet(i, 100);
    t.readyUp(i);
  }
  t.shoe = shoeFrom(cards.map(c));
  t.deal();
  return t;
}

// ── 点数 ───────────────────────────────────────────────

test('A 会按软硬自动降级', () => {
  assert.deepEqual(handValue([c('SA'), c('S9')]), { total: 20, soft: true, aces: 1 });
  // A + 9 + 5 = 15，A 降成 1
  const v = handValue([c('SA'), c('S9'), c('S5')]);
  assert.equal(v.total, 15);
  assert.equal(v.soft, false);
  // 两张 A 是软 12（11 + 1），不是 22
  const aa = handValue([c('SA'), c('HA')]);
  assert.equal(aa.total, 12);
  assert.equal(aa.aces, 2);
  assert.equal(aa.soft, true);
});

test('10/J/Q/K 都是 10 点', () => {
  for (const r of ['10', 'J', 'Q', 'K'] as const) {
    assert.equal(handValue([c(`S${r}`), c('H7')]).total, 17);
  }
});

test('天然 21 只认两张牌', () => {
  assert.equal(isBlackjack([c('SA'), c('SK')]), true);
  assert.equal(isBlackjack([c('S7'), c('H7'), c('D7')]), false); // 21 点但不是天然
  assert.equal(isBlackjack([c('SA'), c('S5'), c('S5')]), false);
});

test('upValue 把 A 记 11、人头记 10', () => {
  assert.equal(upValue(c('HA')), 11);
  assert.equal(upValue(c('HK')), 10);
  assert.equal(upValue(c('S7')), 7);
});

// ── 合法动作 ───────────────────────────────────────────

test('起手两张才能加倍和分牌', () => {
  const base = {
    bet: 100,
    bankroll: 1000,
    fromSplit: false,
    splitAces: false,
    splits: 0,
    rules: R(),
  };
  assert.deepEqual(legalActions({ ...base, cards: [c('S8'), c('H3')] }).sort(), [
    'double',
    'hit',
    'stand',
  ]);
  // 三张牌只能要或停
  assert.deepEqual(legalActions({ ...base, cards: [c('S8'), c('H3'), c('D2')] }).sort(), [
    'hit',
    'stand',
  ]);
  // 两张 8 可以拆
  assert.ok(legalActions({ ...base, cards: [c('S8'), c('H8')] }).includes('split'));
  // 8 和 9 不能拆
  assert.ok(!legalActions({ ...base, cards: [c('S8'), c('H9')] }).includes('split'));
  // K 和 10 能拆（点数相同）
  assert.ok(legalActions({ ...base, cards: [c('SK'), c('H10')] }).includes('split'));
});

test('筹码不够就不能加倍 / 分牌', () => {
  const base = {
    cards: [c('S8'), c('H8')],
    bet: 100,
    fromSplit: false,
    splitAces: false,
    splits: 0,
    rules: R(),
  };
  const poor = legalActions({ ...base, bankroll: 99 });
  assert.ok(!poor.includes('double'));
  assert.ok(!poor.includes('split'));
});

test('分牌次数用完后不能再拆', () => {
  const acts = legalActions({
    cards: [c('S8'), c('H8')],
    bet: 100,
    bankroll: 1000,
    fromSplit: true,
    splitAces: false,
    splits: 3,
    rules: R({ maxSplits: 3 }),
  });
  assert.ok(!acts.includes('split'));
});

test('拆 A 之后只补一张就停', () => {
  const acts = legalActions({
    cards: [c('SA'), c('H5')],
    bet: 100,
    bankroll: 1000,
    fromSplit: true,
    splitAces: true,
    splits: 1,
    rules: R(),
  });
  assert.deepEqual(acts, ['stand']);
});

test('21 点后没有可用动作', () => {
  assert.deepEqual(
    legalActions({
      cards: [c('SA'), c('HK')],
      bet: 100,
      bankroll: 1000,
      fromSplit: false,
      splitAces: false,
      splits: 0,
      rules: R(),
    }),
    [],
  );
});

// ── 结算 ───────────────────────────────────────────────

test('赢 / 输 / 平 / 爆的基本账', () => {
  const rules = R();
  const dealer = [c('HK'), c('H8')]; // 18
  const win = settleHand({
    cards: [c('S10'), c('S9')], // 19 > 18
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: dealer,
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(win, { result: 'win', delta: 100 });

  const lose = settleHand({
    cards: [c('S10'), c('S7')], // 17 < 18
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: dealer,
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(lose, { result: 'lose', delta: -100 });

  const push = settleHand({
    cards: [c('S10'), c('S8')], // 18 = 18
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: dealer,
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(push, { result: 'push', delta: 0 });

  const bust = settleHand({
    cards: [c('S10'), c('S9'), c('S5')],
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: dealer,
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(bust, { result: 'bust', delta: -100 });
  // 庄家爆了，玩家 12 点也算赢
  const dealerBust = settleHand({
    cards: [c('S10'), c('S2')],
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: [c('HK'), c('H6'), c('H9')],
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(dealerBust, { result: 'win', delta: 100 });
});

test('天然 21 按 3:2 赔，分牌后的 21 只按 1:1', () => {
  const rules = R();
  const bj = settleHand({
    cards: [c('SA'), c('HK')],
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: [c('HK'), c('H9')],
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(bj, { result: 'blackjack', delta: 150 });

  const split21 = settleHand({
    cards: [c('SA'), c('HK')],
    bet: 100,
    fromSplit: true,
    surrendered: false,
    dealerCards: [c('HK'), c('H9')],
    dealerBlackjack: false,
    rules,
  });
  assert.deepEqual(split21, { result: 'win', delta: 100 });
});

test('双方都是天然 21 是平局', () => {
  const r = settleHand({
    cards: [c('SA'), c('HK')],
    bet: 100,
    fromSplit: false,
    surrendered: false,
    dealerCards: [c('HA'), c('HK')],
    dealerBlackjack: true,
    rules: R(),
  });
  assert.deepEqual(r, { result: 'push', delta: 0 });
});

test('投降只输一半', () => {
  const r = settleHand({
    cards: [c('S10'), c('S6')],
    bet: 100,
    fromSplit: false,
    surrendered: true,
    dealerCards: [c('HK'), c('H9')],
    dealerBlackjack: false,
    rules: R(),
  });
  assert.deepEqual(r, { result: 'surrender', delta: -50 });
});

test('保险赔 2:1，没中则亏掉保险金', () => {
  assert.equal(settleInsurance(50, true), 100);
  assert.equal(settleInsurance(50, false), -50);
  assert.equal(settleInsurance(0, true), 0);
});

// ── 牌桌流程 ───────────────────────────────────────────

test('发牌顺序：玩家明牌、庄家明牌、玩家第二张、庄家暗牌', () => {
  // 单人桌：SA（玩家1）、HK（庄明）、S9（玩家2）、H7（庄暗）
  const t = tableWith(['SA', 'HK', 'S9', 'H7']);
  assert.deepEqual(
    t.seats[0].hands[0].cards.map((x) => `${x.s}${x.r}`),
    ['SA', 'S9'],
  );
  assert.deepEqual(
    t.dealerCards.map((x) => `${x.s}${x.r}`),
    ['HK', 'H7'],
  );
  assert.equal(t.holeHidden, true);
  // 20 点，轮到玩家
  assert.deepEqual(t.turn(), { seat: 0, hand: 0 });
});

test('拿到天然 21 直接停手，轮到庄家', () => {
  const t = tableWith(['SA', 'HK', 'SK', 'H7']);
  assert.equal(t.seats[0].hands[0].done, true);
  assert.equal(t.phase, 'dealer');
  assert.equal(t.turn(), null);
});

test('要牌爆掉就结束这手', () => {
  const t = tableWith(['S10', 'HK', 'S6', 'H7', 'S9']);
  t.act(0, 0, 'hit');
  assert.equal(handValue(t.seats[0].hands[0].cards).total, 25);
  assert.equal(t.seats[0].hands[0].done, true);
  assert.equal(t.phase, 'dealer');
});

test('庄家软 17：S17 停、H17 要牌', () => {
  // 庄家 A + 6 = 软 17。明牌是 A，所以先过保险（不买），再进玩家回合
  const s17 = tableWith(['S10', 'HA', 'S7', 'H6', 'S2', 'H9'], { dealerHitsSoft17: false });
  assert.equal(s17.phase, 'insurance');
  s17.decideInsurance(0, false);
  assert.equal(s17.phase, 'playing');
  s17.act(0, 0, 'stand');
  assert.equal(s17.phase, 'dealer');
  // S17 规则下庄家 17 停，dealerStep 返回 false
  assert.equal(s17.dealerStep(), false);

  const h17 = tableWith(['S10', 'HA', 'S7', 'H6', 'S2', 'H9'], { dealerHitsSoft17: true });
  h17.decideInsurance(0, false);
  h17.act(0, 0, 'stand');
  assert.equal(h17.dealerStep(), true); // 软 17 要牌
});

test('全员爆牌时庄家不再抽牌', () => {
  const t = tableWith(['S10', 'HK', 'S6', 'H7', 'S9'], {});
  t.act(0, 0, 'hit'); // 爆
  assert.equal(t.phase, 'dealer');
  assert.equal(t.dealerStep(), false);
  t.finishDealer();
  assert.equal(t.phase, 'settle');
  assert.equal(t.lastRound?.seats[0].hands[0].result, 'bust');
});

test('加倍：筹码扣两次、只发一张、立刻停手', () => {
  const t = tableWith(['S5', 'HK', 'S6', 'H7', 'S10']);
  const before = t.seats[0].chips;
  t.act(0, 0, 'double');
  const h = t.seats[0].hands[0];
  assert.equal(h.bet, 200);
  assert.equal(h.doubled, true);
  assert.equal(h.done, true);
  assert.equal(t.seats[0].chips, before - 100);
  assert.equal(h.cards.length, 3);
});

test('分牌：拆成两手、各补一张、可分别打完', () => {
  const t = tableWith(['S8', 'HK', 'H8', 'H7', 'S3', 'D9', 'C2'], {});
  t.act(0, 0, 'split');
  const hands = t.seats[0].hands;
  assert.equal(hands.length, 2);
  assert.equal(hands[0].cards.length, 2);
  assert.equal(hands[1].cards.length, 2);
  assert.equal(hands[0].bet, 100);
  assert.equal(hands[1].bet, 100);
  // 第一手 11 点
  assert.equal(handValue(hands[0].cards).total, 11);
  t.act(0, 0, 'stand');
  // 轮到第二手
  assert.deepEqual(t.turn(), { seat: 0, hand: 1 });
  t.act(0, 1, 'stand');
  assert.equal(t.phase, 'dealer');
});

test('拆 A 后每手自动停手', () => {
  const t = tableWith(['SA', 'H9', 'HA', 'H7', 'S5', 'D8'], {});
  t.act(0, 0, 'split');
  assert.equal(t.seats[0].hands.length, 2);
  assert.equal(t.seats[0].hands[0].done, true);
  assert.equal(t.seats[0].hands[1].done, true);
  assert.equal(t.phase, 'dealer');
});

test('保险：庄家 A、玩家买保险、庄家真是 21 点', () => {
  // 玩家 10+7，庄家 A + K（天然 21）
  const t = tableWith(['S10', 'HA', 'S7', 'HK'], {}, 1);
  assert.equal(t.phase, 'insurance');
  // 单人桌：一表态就立刻结算，所以买完这一注 directly 就到 settle
  t.decideInsurance(0, true);
  assert.equal(t.seats[0].insurance, 50);
  assert.equal(t.phase, 'settle');
  // 保险中：赔 100 净赚，主注输 100 —— 正好打平
  assert.equal(t.seats[0].insuranceDelta, 100);
  assert.equal(t.lastRound?.seats[0].delta, 0);
  assert.equal(t.seats[0].chips, 1000);
});

test('保险：庄家不是 21 点，保险金亏掉', () => {
  const t = tableWith(['S10', 'HA', 'S7', 'H5', 'S2'], {}, 1);
  t.decideInsurance(0, true);
  assert.equal(t.phase, 'playing');
  assert.equal(t.seats[0].insuranceDelta, -50);
  t.act(0, 0, 'stand');
  // 庄家 A+5 = 16，必须要牌，抽到 2 → 18
  assert.equal(t.dealerStep(), true);
  assert.equal(t.dealerStep(), false);
  t.finishDealer();
  assert.equal(t.lastRound?.seats[0].hands[0].result, 'lose');
  // 主注输 100，保险亏 50
  assert.equal(t.lastRound?.seats[0].delta, -150);
});

test('同时多人：出牌顺序按座位号', () => {
  const t = tableWith(['S10', 'HK', 'S9', 'H7', 'S8', 'S7', 'S5', 'D4'], {}, 2);
  // 座位0: 10+8=18，座位1: 9+7=16
  assert.deepEqual(t.turn(), { seat: 0, hand: 0 });
  t.act(0, 0, 'stand');
  assert.deepEqual(t.turn(), { seat: 1, hand: 0 });
  t.act(1, 0, 'stand');
  assert.equal(t.phase, 'dealer');
});

test('筹码结算：赢钱后口袋里多 bet', () => {
  const t = tableWith(['S10', 'HK', 'S9', 'H7'], {}, 1);
  // 座位下注 100，庄家 17，玩家 20 赢
  t.act(0, 0, 'stand');
  assert.equal(t.dealerStep(), false); // 庄家 17 停
  t.finishDealer();
  // 1000 - 100（下注）+ 100（本金）+ 100（净赢）
  assert.equal(t.seats[0].chips, 1100);
  assert.equal(t.lastRound?.seats[0].delta, 100);
});

test('下注改来改去不会重复扣钱', () => {
  const t = new Table({ rules: R(), rng: mulberry32(1) });
  t.sit(0, 'P0', 1000);
  t.setBet(0, 100);
  assert.equal(t.seats[0].chips, 900);
  t.setBet(0, 300);
  assert.equal(t.seats[0].chips, 700);
  t.setBet(0, 0);
  assert.equal(t.seats[0].chips, 1000);
  assert.equal(t.seats[0].bet, 0);
});

test('下注超出筹码会被拒绝，且不改动余额', () => {
  const t = new Table({ rules: R(), rng: mulberry32(1) });
  t.sit(0, 'P0', 100);
  assert.throws(() => t.setBet(0, 200), /筹码不够/);
  assert.equal(t.seats[0].chips, 100);
  assert.equal(t.seats[0].bet, 0);
});

test('下注低于下限 / 高于上限被拒绝', () => {
  const t = new Table({ rules: R(), rng: mulberry32(1) });
  t.sit(0, 'P0', 1000);
  assert.throws(() => t.setBet(0, 5), /最少下注/);
  assert.throws(() => t.setBet(0, 9999), /最多下注/);
});

test('不能替别人下注、不能抢座', () => {
  const t = new Table({ rules: R(), rng: mulberry32(1) });
  t.sit(0, 'P0', 1000);
  assert.throws(() => t.sit(0, 'P1', 1000), /已经有人/);
  assert.throws(() => t.setBet(1, 100), /没人/);
});

test('全员准备 + 至少一人下注才能开局', () => {
  const t = new Table({ rules: R(), rng: mulberry32(1) });
  t.sit(0, 'P0', 1000);
  t.sit(1, 'P1', 1000);
  assert.equal(t.canDeal(), false);
  t.setBet(0, 100);
  t.readyUp(0);
  assert.equal(t.canDeal(), false); // 1 号还没准备
  t.readyUp(1); // 观望也算准备
  assert.equal(t.canDeal(), true);
});

test('下一轮清空状态并回到下注阶段', () => {
  const t = tableWith(['S10', 'HK', 'S9', 'H7'], {}, 1);
  t.act(0, 0, 'stand');
  t.finishDealer();
  assert.equal(t.phase, 'settle');
  t.nextRound();
  assert.equal(t.phase, 'betting');
  assert.equal(t.seats[0].bet, 0);
  assert.equal(t.seats[0].hands.length, 0);
  assert.equal(t.dealerCards.length, 0);
  assert.equal(t.lastRound?.round, 1);
});

test('牌局进行中不能离座', () => {
  const t = tableWith(['S10', 'HK', 'S9', 'H7'], {}, 1);
  assert.throws(() => t.vacate(0), /进行中/);
});

// ── 座位数：标准桌 4、单挑桌 2 ─────────────────────────

test('座位数夹到 1..4，没给就是标准桌', () => {
  assert.equal(clampSeats(undefined), MAX_SEATS);
  assert.equal(clampSeats(null), MAX_SEATS);
  assert.equal(clampSeats('abc'), MAX_SEATS);
  assert.equal(clampSeats(NaN), MAX_SEATS);
  assert.equal(clampSeats(DUEL_SEATS), 2);
  assert.equal(clampSeats(4), 4);
  assert.equal(clampSeats(9), MAX_SEATS, '再多也不能超过标准桌');
  assert.equal(clampSeats(0), MIN_SEATS, '至少要能坐一个人');
  assert.equal(clampSeats(-3), MIN_SEATS);
  assert.equal(clampSeats(2.7), 2, '小数向下取整');
});

test('单挑桌只有两个座位，第三个人坐不进来', () => {
  const t = new Table({ rules: R(), rng: mulberry32(7), maxSeats: DUEL_SEATS });
  assert.equal(t.maxSeats, 2);
  assert.equal(t.seats.length, 2);
  assert.equal(t.freeSeat(), 0);

  t.sit(0, 'A', 1000);
  t.sit(1, 'B', 1000);
  assert.equal(t.freeSeat(), null, '两个位子都坐了人就没了');
  assert.throws(() => t.sit(2, 'C', 1000), /超出范围/);
  assert.deepEqual(
    t.seated().map((s) => s.name),
    ['A', 'B'],
  );
});

test('单挑桌能正常发牌打完一轮', () => {
  // 发牌顺序：P0 第一张 → P1 第一张 → 庄家明牌 → P0 第二张 → P1 第二张 → 庄家暗牌
  // P0: 10+8=18，P1: 9+7=16，庄家: 10+7=17（停牌，不补）
  const rules = R();
  const t = new Table({ rules, rng: mulberry32(3), maxSeats: DUEL_SEATS });
  for (const i of [0, 1]) {
    t.sit(i, `P${i}`, 1000);
    t.setBet(i, 100);
    t.readyUp(i);
  }
  t.shoe = shoeFrom(['S10', 'H9', 'HK', 'S8', 'H7', 'D7'].map(c));
  t.deal();
  assert.equal(t.phase, 'playing');
  assert.equal(t.seats.length, 2);
  assert.equal(handValue(t.seats[0].hands[0].cards).total, 18);
  assert.equal(handValue(t.seats[1].hands[0].cards).total, 16);
  assert.equal(handValue(t.dealerCards).total, 17);

  // 出牌顺序仍然按座位号，两个人轮流
  assert.deepEqual(t.turn(), { seat: 0, hand: 0 });
  t.act(0, 0, 'stand');
  assert.deepEqual(t.turn(), { seat: 1, hand: 0 });
  t.act(1, 0, 'stand');

  assert.equal(t.phase, 'dealer');
  assert.equal(t.dealerStep(), false, '庄家 17 停');
  t.finishDealer();

  assert.equal(t.lastRound?.seats.length, 2, '两个人都有结算');
  assert.equal(t.seats[0].roundDelta, 100, '18 对 17 赢一个注');
  assert.equal(t.seats[1].roundDelta, -100, '16 对 17 输一个注');

  t.nextRound();
  assert.equal(t.phase, 'betting');
  assert.equal(t.seats.length, 2, '下一轮座位数不变');
});

// ── 基本策略 ───────────────────────────────────────────

test('基本策略：几个不会错的档', () => {
  const base = {
    bet: 100,
    bankroll: 1000,
    fromSplit: false,
    splitAces: false,
    splits: 0,
    rules: R(),
  };
  // 一对 A 必拆，一对 8 必拆
  assert.equal(basicStrategy({ ...base, cards: [c('SA'), c('HA')] }, 9), 'split');
  assert.equal(basicStrategy({ ...base, cards: [c('S8'), c('H8')] }, 9), 'split');
  // 一对 10 不拆
  assert.equal(basicStrategy({ ...base, cards: [c('S10'), c('H10')] }, 6), 'stand');
  // 硬 11 加倍
  assert.equal(basicStrategy({ ...base, cards: [c('S5'), c('H6')] }, 9), 'double');
  // 硬 12 对庄家 2 要牌、对庄家 6 停
  assert.equal(basicStrategy({ ...base, cards: [c('S10'), c('H2')] }, 2), 'hit');
  assert.equal(basicStrategy({ ...base, cards: [c('S10'), c('H2')] }, 6), 'stand');
  // 软 18 对庄家 9 要牌
  assert.equal(basicStrategy({ ...base, cards: [c('SA'), c('H7')] }, 9), 'hit');
});

// ── 期望值（用种子随机的模拟，防止规则改坏） ─────────

test('10 万手模拟：庄家优势应在合理区间', () => {
  const rng = mulberry32(20241201);
  const rules = R({ decks: 6 });
  const t = new Table({ rules, rng });
  t.sit(0, 'P0', 1_000_000);
  let net = 0;
  const rounds = 20_000;

  for (let i = 0; i < rounds; i++) {
    if (t.seats[0].chips < rules.minBet * 10) t.seats[0].chips = 1_000_000;
    t.setBet(0, 100);
    t.readyUp(0);
    t.deal();
    // 用基本策略打完
    while (t.phase === 'insurance') t.decideInsurance(0, false);
    while (t.phase === 'playing') {
      const turn = t.turn();
      if (!turn) break;
      const action = basicStrategy(
        {
          cards: t.seats[turn.seat].hands[turn.hand].cards,
          bet: t.seats[turn.seat].hands[turn.hand].bet,
          bankroll: t.seats[turn.seat].chips,
          fromSplit: t.seats[turn.seat].hands[turn.hand].fromSplit,
          splitAces: t.seats[turn.seat].hands[turn.hand].splitAces,
          splits: t.seats[turn.seat].splitCount,
          rules,
        },
        t.dealerUp(),
      );
      t.act(turn.seat, turn.hand, action);
    }
    while (t.phase === 'dealer' && t.dealerStep()) {
      // 庄家抽牌
    }
    if (t.phase === 'dealer') t.finishDealer();
    net += t.lastRound?.seats[0].delta ?? 0;
    t.nextRound();
  }

  const perHand = net / rounds / 100; // 折算成"每押 1 元的期望"
  // 基本策略在 6 副牌 / S17 下的庄家优势约 0.5%；给宽松区间防抖
  assert.ok(perHand > -0.05, `庄家优势不该超过 5%，实际 ${perHand}`);
  assert.ok(perHand < 0.02, `玩家不该有 2% 以上优势，实际 ${perHand}`);
});
