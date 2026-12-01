/**
 * 大厅：建房 / 加入 / 战绩 / 排行榜 / 在线名单。
 * 所有数字都来自服务端，界面不做二次计算（除了把胜负算成百分比显示）。
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { api } from './api.ts';
import type { BoardRow, HistoryRow, Me, PresenceRow, Stats } from './api.ts';
import { PlayingCard } from './Card.tsx';
import { DEFAULT_RULES } from '@ershiyi/rules';

interface Props {
  me: Me;
  onEnter: (code: string, opts?: { aiFill?: boolean; rules?: unknown; seats?: number }) => void;
  onLogout: () => void;
}

type Tab = 'play' | 'stats' | 'board' | 'online';

function StatGrid({ stats }: { stats: Stats }) {
  const items: Array<[string, string]> = [
    ['净筹码', stats.netChips > 0 ? `+${stats.netChips}` : `${stats.netChips}`],
    ['总局数', `${stats.hands}`],
    ['胜 / 负 / 和', `${stats.wins} / ${stats.losses} / ${stats.pushes}`],
    ['胜率', stats.hands > 0 ? `${(stats.winRate * 100).toFixed(1)}%` : '—'],
    ['21 点次数', `${stats.blackjacks}`],
    ['爆牌次数', `${stats.busts}`],
    ['单局最佳', stats.bestWin > 0 ? `+${stats.bestWin}` : '—'],
  ];
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: 8 }}>
      {items.map(([k, v]) => (
        <div key={k} className="card-panel" style={{ padding: '10px 12px' }}>
          <div className="hint">{k}</div>
          <div style={{ fontSize: 18, fontVariantNumeric: 'tabular-nums' }}>{v}</div>
        </div>
      ))}
    </div>
  );
}

export function Lobby({ me, onEnter, onLogout }: Props): ReactElement {
  const [tab, setTab] = useState<Tab>('play');
  const [code, setCode] = useState('');
  const [aiFill, setAiFill] = useState(false);
  const [duel, setDuel] = useState(false);
  const [rules, setRules] = useState(DEFAULT_RULES);
  const [err, setErr] = useState('');
  const [stats, setStats] = useState<Stats>(me.stats);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [board, setBoard] = useState<BoardRow[]>([]);
  const [online, setOnline] = useState<PresenceRow[]>([]);
  const [busy, setBusy] = useState(false);

  const loadOnline = useCallback(async () => {
    try {
      const r = await api.presence();
      setOnline(r.rows);
    } catch {
      /* 在线列表挂了不影响打牌 */
    }
  }, []);

  // 在线名单每 15 秒刷一次；请求本身就是心跳
  useEffect(() => {
    void loadOnline();
    const t = setInterval(() => void loadOnline(), 15_000);
    return () => clearInterval(t);
  }, [loadOnline]);

  useEffect(() => {
    if (tab !== 'stats') return;
    void (async () => {
      try {
        const r = await api.history(30);
        setHistory(r.rows);
      } catch {
        /* 忽略 */
      }
    })();
  }, [tab]);

  useEffect(() => {
    if (tab !== 'board') return;
    void (async () => {
      try {
        const r = await api.leaderboard(20);
        setBoard(r.rows);
      } catch {
        /* 忽略 */
      }
    })();
  }, [tab]);

  const createRoom = (): void => {
    setErr('');
    // 单挑桌只开 2 个座位；AI 补位照旧可用（一个人也能跟 AI 打单挑）
    onEnter('', { aiFill, rules, seats: duel ? 2 : 4 });
  };

  const joinRoom = async (): Promise<void> => {
    setErr('');
    const c = code.trim();
    if (!/^\d{6}$/.test(c)) {
      setErr('房号是 6 位数字');
      return;
    }
    setBusy(true);
    try {
      onEnter(c);
    } finally {
      setBusy(false);
    }
  };

  const resetStats = async (): Promise<void> => {
    if (!confirm('战绩清零，不能恢复。确定吗？')) return;
    try {
      const r = await api.resetStats();
      setStats(r.stats);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="wrap">
      <div className="row" style={{ marginBottom: 16 }}>
        <h1 className="title" style={{ fontSize: 24 }}>
          21 点
        </h1>
        <span className="grow" />
        <span className="hint">{me.user.username}</span>
        <button className="ghost" style={{ padding: '6px 14px', fontSize: 13 }} onClick={onLogout}>
          退出登录
        </button>
      </div>

      <div className="tabs">
        <button className={tab === 'play' ? 'on' : ''} onClick={() => setTab('play')}>
          开桌
        </button>
        <button className={tab === 'stats' ? 'on' : ''} onClick={() => setTab('stats')}>
          战绩
        </button>
        <button className={tab === 'board' ? 'on' : ''} onClick={() => setTab('board')}>
          排行
        </button>
        <button className={tab === 'online' ? 'on' : ''} onClick={() => setTab('online')}>
          在线
        </button>
      </div>

      {err && <p className="err">{err}</p>}

      {tab === 'play' && (
        <>
          <div className="card-panel" style={{ marginBottom: 12 }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <span className="hint">我有房号</span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="grow"
                placeholder="6 位房号"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void joinRoom();
                }}
              />
              <button className="primary" disabled={busy || code.length !== 6} onClick={() => void joinRoom()}>
                加入
              </button>
            </div>
          </div>

          <div className="card-panel">
            <p className="hint" style={{ marginTop: 0 }}>
              开一间新房，进去后拿到 6 位房号，发给朋友就行。
            </p>
            <div className="switch-row">
              <div>
                <div>单挑桌</div>
                <div className="hint">只开 2 个座位，你和一个对手各打各的</div>
              </div>
              <button
                type="button"
                className={duel ? 'primary' : 'ghost'}
                style={{ minWidth: 62, padding: '6px 12px', fontSize: 13 }}
                onClick={() => setDuel((v) => !v)}
              >
                {duel ? '开' : '关'}
              </button>
            </div>
            <div className="switch-row">
              <div>
                <div>AI 补位</div>
                <div className="hint">空座自动填 AI，一个人也能开局</div>
              </div>
              <button
                type="button"
                className={aiFill ? 'primary' : 'ghost'}
                style={{ minWidth: 62, padding: '6px 12px', fontSize: 13 }}
                onClick={() => setAiFill((v) => !v)}
              >
                {aiFill ? '开' : '关'}
              </button>
            </div>
            <div className="row" style={{ gap: 8, marginTop: 14 }}>
              <button className="primary" style={{ flex: 1 }} onClick={createRoom}>
                开一间{duel ? '单挑桌' : '新桌'}
              </button>
            </div>
            <p className="hint" style={{ marginBottom: 0 }}>
              {duel ? '单挑桌' : '标准桌'}：{duel ? 2 : 4} 个座位 · {rules.decks} 副牌 ·{' '}
              {rules.blackjackPayout === 1.5 ? '3:2' : rules.blackjackPayout === 2 ? '2:1' : '6:5'} 赔率 ·{' '}
              {rules.dealerHitsSoft17 ? '庄家软 17 要牌' : '庄家软 17 停'} · 初始 {rules.startChips} 筹码
            </p>
          </div>
        </>
      )}

      {tab === 'stats' && (
        <>
          <StatGrid stats={stats} />
          <div className="row" style={{ margin: '14px 0 8px' }}>
            <span className="hint">最近的牌</span>
            <span className="grow" />
            <button className="ghost" style={{ padding: '5px 12px', fontSize: 12 }} onClick={() => void resetStats()}>
              清零
            </button>
          </div>
          {history.length === 0 ? (
            <p className="hint">还没有记录。打一局就有了。</p>
          ) : (
            <table className="hist">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>房号</th>
                  <th>局</th>
                  <th>结果</th>
                  <th style={{ textAlign: 'right' }}>盈亏</th>
                </tr>
              </thead>
              <tbody>
                {history.map((r) => (
                  <tr key={r.id}>
                    <td>{new Date(r.created_at * 1000).toLocaleString('zh-CN', { hour12: false })}</td>
                    <td>{r.room_code}</td>
                    <td>{r.round_no}</td>
                    <td>{r.result === 'blackjack' ? '21 点' : r.result === 'win' ? '赢' : r.result === 'push' ? '和' : r.result === 'bust' ? '爆牌' : r.result === 'surrender' ? '投降' : '输'}</td>
                    <td style={{ textAlign: 'right', color: r.delta > 0 ? 'var(--green)' : r.delta < 0 ? '#ffb4ae' : undefined }}>
                      {r.delta > 0 ? `+${r.delta}` : r.delta}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === 'board' && (
        <div className="list">
          {board.length === 0 ? (
            <p className="hint">还没有人上榜（打满 20 手才计入）。</p>
          ) : (
            board.map((r, i) => (
              <div className="list-row" key={r.username}>
                <span className="pos">{i + 1}</span>
                <span className="grow">{r.username}</span>
                <span className="hint">{r.hands} 手</span>
                <span style={{ color: r.net_chips > 0 ? 'var(--green)' : '#ffb4ae', fontVariantNumeric: 'tabular-nums' }}>
                  {r.net_chips > 0 ? `+${r.net_chips}` : r.net_chips}
                </span>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'online' && (
        <div className="list">
          {online.length === 0 ? (
            <p className="hint">现在大厅里没人。</p>
          ) : (
            online.map((r) => (
              <div className="list-row" key={r.id}>
                <span className="grow">{r.username}</span>
                {r.status === 'playing' ? (
                  <span className="tag">牌局中 {r.roomCode}</span>
                ) : (
                  <span className="tag me">大厅</span>
                )}
              </div>
            ))
          )}
        </div>
      )}

      <div className="hero" style={{ marginTop: 28 }}>
        <div className="hero-hand">
          <PlayingCard card={{ s: 'C', r: 'A' }} small />
          <PlayingCard card={{ s: 'D', r: '10' }} small />
        </div>
      </div>
    </div>
  );
}
