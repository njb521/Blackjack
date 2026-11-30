/**
 * buildView 是唯一的信息出口 —— 21 点里唯一能作弊的地方就是庄家的暗牌，
 * 所以这里逐阶段验证"该藏的时候真的没发出去"，而不是"前端没渲染"。
 *
 * 这些断言必须跑得比网页快：node --test 直接调函数，不连网络。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_RULES, Table, createShoe, shoeFrom, type Card } from '@ershiyi/rules';
import { buildView } from '../src/view.ts';

const extra = { log: [], shoeLeft: 0, hostSeat: 0 };

function card(s: string): Card {
  const suit = s.slice(-1) as Card['s'];
  const rank = s.slice(0, -1) as Card['r'];
  return { s: suit, r: rank };
}

/** 固定牌靴的牌桌：牌按发牌顺序给（先每人一张 → 庄家明牌 → 每人第二张 → 庄家暗牌） */
function fixedTable(cards: string[], seatCount = 1): Table {
  const t = new Table({ rules: DEFAULT_RULES, rng: () => 0.5 });
  for (let i = 0; i < seatCount; i++) t.sit(i, `P${i + 1}`, 1000);
  t.shoe = shoeFrom(cards.map(card), DEFAULT_RULES.decks);
  return t;
}

function betAll(t: Table): void {
  for (const s of t.seated()) {
    t.setBet(s.seat, 10);
    t.readyUp(s.seat, true);
  }
}

test('暗牌未翻：View 里庄家只有一张牌', () => {
  // 顺序：P1 第一张 5S，庄家明牌 9H，P1 第二张 7D，庄家暗牌 KH
  const t = fixedTable(['5S', '9H', '7D', 'KH']);
  betAll(t);
  t.deal();

  const v = buildView(t, 0, '123456', extra);
  assert.equal(v.holeHidden, true);
  assert.equal(v.dealerCards.length, 1, '暗牌不能出现在 View 里');
  assert.equal(v.dealerCards[0].r, '9');
  assert.equal(v.dealerTotal, 9, 'dealerTotal 只算明牌，不能把暗牌算进去');
});

test('结算后：View 里庄家两张牌都在', () => {
  const t = fixedTable(['5S', '9H', '7D', 'KH']);
  betAll(t);
  t.deal();
  while (t.phase === 'playing') t.act(0, 0, 'stand');
  t.revealHole();
  while (t.dealerStep());
  t.finishDealer();

  const v = buildView(t, 0, '123456', extra);
  assert.equal(v.phase, 'settle');
  assert.equal(v.holeHidden, false);
  assert.equal(v.dealerCards.length, 2);
  assert.equal(v.dealerTotal, 19);
  assert.ok(v.lastRound, '结算后要带上本局结果');
  assert.equal(v.lastRound.dealerCards.length, 2);
});

test('暗牌是 A 也不能提前泄漏成 21 点', () => {
  // 庄家 明 6 / 暗 A —— 如果暗牌漏出去，dealerTotal 会变成 17 或 5/17
  const t = fixedTable(['10S', '6H', '9D', 'AH']);
  betAll(t);
  t.deal();

  const v = buildView(t, 0, '345678', extra);
  assert.equal(v.dealerCards.length, 1);
  assert.equal(v.dealerTotal, 6);
});

test('庄家明牌 A 时进入保险阶段，保险阶段同样藏暗牌', () => {
  const t = fixedTable(['10S', 'AH', '9D', 'KH']);
  betAll(t);
  t.deal();

  assert.equal(t.phase, 'insurance');
  const v = buildView(t, 0, '111111', extra);
  assert.equal(v.canInsurance, true);
  assert.equal(v.dealerCards.length, 1, '保险阶段也不能看到暗牌');
});

test('别人手里的牌是公开的（21 点没有隐藏手牌）', () => {
  const t = fixedTable(['5S', '9H', '7D', 'KH', '2C', '3C'], 2);
  betAll(t);
  t.deal();

  const v = buildView(t, 0, '222222', extra);
  const other = v.seats.find((s) => s.seat === 1);
  assert.ok(other);
  assert.equal(other.hands[0].cards.length, 2, '对手手牌是公开信息');
});

test('没坐人的座位不出现在 View 里', () => {
  const t = fixedTable(['5S', '9H', '7D', 'KH']);
  betAll(t);
  t.deal();

  const v = buildView(t, 0, '333333', extra);
  assert.equal(v.seats.length, 1);
  assert.equal(v.emptySeats, 3, '4 个座位里只坐了 1 个');
});

test('只有轮到自己时才给出可行动作', () => {
  const t = fixedTable(['5S', '9H', '7D', 'KH', '2C', '3C'], 2);
  betAll(t);
  t.deal();

  const me = buildView(t, 0, '444444', extra);
  const other = buildView(t, 1, '444444', extra);

  assert.deepEqual(me.seats[0].hands[0].actions.sort(), ['double', 'hit', 'stand']);
  assert.equal(me.seats[0].hands[0].active, true);
  assert.deepEqual(other.seats[1].hands[0].actions, [], '没轮到的座位不该收到可行动作');
  assert.equal(other.seats[1].hands[0].active, false);
  assert.equal(other.turn?.seat, 0);
});

test('房主标记只对 hostSeat 那个座位为真', () => {
  const t = fixedTable(['5S', '9H', '7D', 'KH', '2C', '3C'], 2);
  betAll(t);
  t.deal();

  const host = buildView(t, 1, '555555', { log: [], shoeLeft: 0, hostSeat: 1 });
  const guest = buildView(t, 0, '555555', { log: [], shoeLeft: 0, hostSeat: 1 });
  assert.equal(host.isHost, true);
  assert.equal(guest.isHost, false);
  assert.equal(guest.hostSeat, 1);
});

test('牌靴是新的时候也能正常出 View（不是崩在空鞋上）', () => {
  const t = new Table({ rules: DEFAULT_RULES, rng: () => 0.3 });
  t.sit(0, 'P1', 1000);
  t.shoe = createShoe(DEFAULT_RULES.decks, () => 0.3);
  betAll(t);
  t.deal();

  const v = buildView(t, 0, '666666', extra);
  assert.equal(v.phase === 'playing' || v.phase === 'insurance' || v.phase === 'dealer', true);
  assert.ok(v.seats[0].hands[0].cards.length === 2);
});
