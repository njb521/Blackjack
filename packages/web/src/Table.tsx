/**
 * 牌桌。所有渲染都由一份 View 快照驱动 —— 服务端推什么就画什么，
 * 本地不保留任何"我觉得应该怎样"的状态，避免和服务端打架。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { CardRow, PlayingCard } from './Card.tsx';
import { ACTION_TEXT, CHIP_STEPS, PHASE_TEXT, RESULT_TEXT, signed } from './view.ts';
import type { HandAction, HandView, SeatView, View } from './view.ts';
import { RulesPanel } from './RulesPanel.tsx';

interface Props {
  view: View;
  send: (type: string, payload?: Record<string, unknown>) => void;
  onExit: () => void;
}

function totalClass(h: HandView): string {
  const c = ['total-badge'];
  if (h.bust) c.push('bust');
  else if (h.cards.length === 2 && h.total === 21) c.push('bj');
  else if (h.soft) c.push('soft');
  return c.join(' ');
}

/** 一手的点数徽章：软牌写成 17/7 这种两可形式，玩家更好判断 */
function Total({ h }: { h: HandView }) {
  const label = h.soft && h.total - 10 > 0 ? `${h.total}/${h.total - 10}` : `${h.total}`;
  return <span className={totalClass(h)}>{label}</span>;
}

function MyActions({
  actions,
  disabled,
  onAct,
}: {
  actions: HandAction[];
  disabled: boolean;
  onAct: (a: HandAction) => void;
}) {
  return (
    <div className="buttons">
      {actions.map((a) => (
        <button
          key={a}
          className={a === 'stand' ? 'primary' : a === 'surrender' ? 'danger' : ''}
          disabled={disabled}
          onClick={() => onAct(a)}
        >
          {ACTION_TEXT[a]}
        </button>
      ))}
    </div>
  );
}

/** 单个座位。自己那格高亮，轮到时描金边。 */
function SeatBox({
  s,
  me,
  turnSeat,
  onSitSlot,
}: {
  s: SeatView | null;
  me: boolean;
  turnSeat: number | null;
  onSitSlot?: () => void;
}) {
  if (!s) {
    return (
      <div className="seat empty" onClick={onSitSlot}>
        <span className="hint">空位</span>
      </div>
    );
  }

  const isTurn = turnSeat === s.seat;
  const cls = ['seat'];
  if (me) cls.push('me');
  if (isTurn) cls.push('turn');
  if (!s.inRound && s.hands.length === 0) cls.push('done');

  return (
    <div className={cls.join(' ')}>
      <div className="seat-head">
        <span className="seat-name" title={s.name}>
          {s.name}
        </span>
        {s.bot && <span className="tag ai">AI</span>}
        {me && <span className="tag me">你</span>}
        {!s.connected && !s.bot && <span className="tag off">掉线</span>}
        {s.ready && !s.inRound && s.bet === 0 && <span className="tag">观望</span>}
      </div>

      <div className="seat-chips">筹码 {s.chips.toLocaleString()}</div>
      <div className="bet-spot">{s.bet > 0 ? `押 ${s.bet}` : ''}</div>

      {s.hands.map((h, i) => (
        <div className="hand-block" key={i}>
          <CardRow
            cards={h.cards}
            small
            hole={false}
          />
          <div className={`hand-meta${h.active ? ' active' : ''}`}>
            <Total h={h} />
            {s.hands.length > 1 && <span>第 {i + 1} 手</span>}
            {h.doubled && <span className="tag">加倍</span>}
            {h.surrendered && <span className="tag">投降</span>}
            {h.result && (
              <span className={h.delta && h.delta > 0 ? 'delta up' : 'delta down'}>
                {RESULT_TEXT[h.result] ?? h.result}
                {h.delta !== null && h.delta !== 0 ? ` ${signed(h.delta)}` : ''}
              </span>
            )}
          </div>
        </div>
      ))}

      {s.insurance > 0 && (
        <div className="hint">
          保险 {s.insurance}
          {s.insuranceDelta !== null && ` → ${signed(s.insuranceDelta)}`}
        </div>
      )}
      {s.roundDelta !== 0 && (
        <div className={`delta ${s.roundDelta > 0 ? 'up' : 'down'}`}>本轮 {signed(s.roundDelta)}</div>
      )}
    </div>
  );
}

export function Table({ view, send, onExit }: Props): ReactElement {
  const [showRules, setShowRules] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [chat, setChat] = useState('');
  const [showSettle, setShowSettle] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const settleRound = useRef<number>(-1);

  const me = view.seats.find((s) => s.seat === view.you) ?? null;
  const myTurn = view.turn !== null && view.turn.seat === view.you;

  // 结算弹窗：每局只弹一次，点掉就不再自动弹回来
  useEffect(() => {
    if (view.phase === 'settle' && view.lastRound && settleRound.current !== view.lastRound.round) {
      settleRound.current = view.lastRound.round;
      setShowSettle(true);
    }
    if (view.phase !== 'settle') setShowSettle(false);
  }, [view.phase, view.lastRound]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view.log.length]);

  // 座位按 0..maxSeats-1 固定格子排，空位画成虚线框。
  // 单挑桌只有 2 格 —— 这时候把 4 个格子排出来会让桌子看起来"缺了两个人"。
  const slots = useMemo(() => {
    const bySeat = new Map<number, SeatView>();
    for (const s of view.seats) bySeat.set(s.seat, s);
    const n = Math.max(1, view.maxSeats || 4);
    return Array.from({ length: n }, (_, i) => bySeat.get(i) ?? null);
  }, [view.seats, view.maxSeats]);

  const myTotalBet = me?.bet ?? 0;
  const available = me ? me.chips + me.bet : 0;

  const addChip = (n: number): void => {
    if (!me) return;
    const next = Math.min(available, Math.min(view.rules.maxBet, myTotalBet + n));
    if (next === myTotalBet) return;
    send('bet', { bet: next });
  };

  const clearBet = (): void => send('bet', { bet: 0 });

  const doAct = (a: HandAction): void => {
    if (!view.turn) return;
    send('act', { hand: view.turn.hand, action: a });
  };

  const sendChat = (): void => {
    const t = chat.trim();
    if (!t) return;
    send('chat', { text: t });
    setChat('');
  };

  const canChangeRules = view.isHost && (view.phase === 'waiting' || view.phase === 'betting');

  return (
    <div className="table-shell">
      <div className="topbar">
        <span>房号</span>
        <span className="code">{view.roomCode}</span>
        <span>·</span>
        <span>第 {view.round} 局</span>
        <span>·</span>
        <span>{PHASE_TEXT[view.phase]}</span>
        {view.maxSeats === 2 && <span className="tag me">单挑</span>}
        <span className="grow" />
        <span className="topbar-right">
          <span title="牌靴剩余张数">牌靴 {view.shoeLeft}</span>
          {view.shoeChanged && <span className="tag">刚换靴</span>}
          <button className="ghost" style={{ padding: '5px 12px' }} onClick={onExit}>
            离开
          </button>
        </span>
      </div>

      {/* 庄家 */}
      <div className="dealer-zone">
        <div className="dealer-label">
          庄家
          {view.dealerCards.length > 0 && (
            <>
              {' · '}
              <span className={view.holeHidden ? 'hint' : ''}>{view.holeHidden ? `${view.dealerTotal}+?` : view.dealerTotal}</span>
            </>
          )}
        </div>
        <CardRow cards={view.dealerCards} hole={view.holeHidden} />
        {view.holeHidden && <span className="hint">暗牌未翻</span>}
      </div>

      {/* 座位 */}
      <div className={`seats${slots.length === 2 ? ' duo' : ''}`}>
        {slots.map((s, i) => (
          <SeatBox key={i} s={s} me={s?.seat === view.you} turnSeat={view.turn?.seat ?? null} />
        ))}
      </div>

      {/* 底部：日志 + 我的操作 */}
      <div className="actionbar">
        {showLog && view.log.length > 0 && (
          <div className="log" ref={logRef}>
            {view.log.map((l) => (
              <div key={l.seq} className={l.seat === view.you ? 'you' : ''}>
                {l.kind === 'chat' ? (
                  <>
                    <strong>{l.name}</strong>：{l.text}
                  </>
                ) : (
                  l.text
                )}
              </div>
            ))}
          </div>
        )}

        {/* 我这一手的牌，放大展示 */}
        {me && me.hands.length > 0 && (
          <div className="my-hand">
            {me.hands.map((h, i) => (
              <div key={i} className="row" style={{ gap: 8 }}>
                <CardRow cards={h.cards} />
                <Total h={h} />
                {h.active && <span className="tag me">该你了</span>}
                {h.result && <span className="hint">{RESULT_TEXT[h.result] ?? h.result}</span>}
              </div>
            ))}
          </div>
        )}

        {/* 动作区：按阶段切换 */}
        <div className="buttons">
          {view.canInsurance && (
            <>
              <button className="primary" onClick={() => send('insurance', { take: true })}>
                买保险（{Math.floor(myTotalBet / 2)}）
              </button>
              <button onClick={() => send('insurance', { take: false })}>不买</button>
            </>
          )}

          {myTurn && <MyActions actions={view.myActions} disabled={false} onAct={doAct} />}

          {view.phase === 'betting' && me && (
            <>
              <div className="chips">
                {CHIP_STEPS.filter((c) => c <= available).map((c) => (
                  <button key={c} className="chip-btn" onClick={() => addChip(c)} title={`押 ${c}`}>
                    {c}
                  </button>
                ))}
              </div>
              {myTotalBet > 0 && (
                <button className="ghost" onClick={clearBet}>
                  清空（{myTotalBet}）
                </button>
              )}
              <button
                className={me.ready ? 'ghost' : 'primary'}
                onClick={() => send('ready', { ready: !me.ready })}
              >
                {me.ready ? '取消准备' : myTotalBet > 0 ? '准备' : '这轮观望'}
              </button>
            </>
          )}

          {view.canDeal && (
            <button className="primary" onClick={() => send('deal')}>
              开局
            </button>
          )}

          {view.canNext && (
            <button className="primary" onClick={() => send('nextRound')}>
              下一局
            </button>
          )}

          {view.emptySeats > 0 && view.isHost && (view.phase === 'betting' || view.phase === 'waiting') && (
            <button onClick={() => send('fillAi')}>AI 补位</button>
          )}

          {me && me.chips < view.rules.minBet && !me.inRound && (
            <button onClick={() => send('rebuy')}>补筹码</button>
          )}

          {canChangeRules && (
            <button className="ghost" onClick={() => setShowRules(true)}>
              规则
            </button>
          )}

          <button className="ghost" onClick={() => setShowLog((v) => !v)}>
            {showLog ? '隐藏日志' : '显示日志'}
          </button>
        </div>

        <form
          className="row"
          style={{ gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            sendChat();
          }}
        >
          <input
            className="grow"
            placeholder="说点什么…"
            maxLength={200}
            value={chat}
            onChange={(e) => setChat(e.target.value)}
            style={{ padding: '8px 12px', fontSize: 13 }}
          />
          <button type="submit" className="ghost" style={{ padding: '6px 14px', fontSize: 13 }}>
            发送
          </button>
        </form>
      </div>

      {/* 结算 */}
      {showSettle && view.lastRound && (
        <div className="modal" onClick={() => setShowSettle(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3>第 {view.lastRound.round} 局结算</h3>
            <div className="row" style={{ gap: 8 }}>
              <span className="hint">庄家</span>
              <CardRow cards={view.lastRound.dealerCards} small />
              <span className="total-badge">{view.lastRound.dealerTotal}</span>
              {view.lastRound.dealerBlackjack && <span className="tag me">21 点</span>}
              {view.lastRound.dealerTotal > 21 && <span className="tag off">爆牌</span>}
            </div>
            <div className="settle-list">
              {view.lastRound.seats.map((s) => (
                <div className="settle-row" key={s.seat}>
                  <span>{s.name}</span>
                  <span className="hint">{s.hands.map((h) => `${h.cards.length} 张`).join(' / ')}</span>
                  <span className={`res delta ${s.delta > 0 ? 'up' : s.delta < 0 ? 'down' : ''}`}>
                    {s.delta === 0 ? '±0' : signed(s.delta)}
                  </span>
                </div>
              ))}
            </div>
            <button className="primary" onClick={() => setShowSettle(false)}>
              知道了
            </button>
          </div>
        </div>
      )}

      {showRules && (
        <RulesPanel
          rules={view.rules}
          onClose={() => setShowRules(false)}
          onSave={(r) => {
            send('setRules', { rules: r });
            setShowRules(false);
          }}
        />
      )}
    </div>
  );
}
