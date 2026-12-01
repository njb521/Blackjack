/**
 * 应用外壳：登录态 → 大厅 → 牌桌。
 *
 * 断线重连：房间页把 reconnectionToken 存进 sessionStorage，刷新页面后自动接回原座位
 * （服务端保留座位 60 秒）。重连失败就退回大厅，不留半死不活的界面。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { api } from './api.ts';
import type { Me } from './api.ts';
import { Auth } from './Auth.tsx';
import { Lobby } from './Lobby.tsx';
import { Table } from './Table.tsx';
import { Conn } from './net.ts';
import type { View } from './view.ts';

const TOKEN_KEY = 'ershiyi.reconnect';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function App(): ReactElement {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [view, setView] = useState<View | null>(null);
  const [toast, setToast] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinErr, setJoinErr] = useState('');
  const conn = useRef<Conn | null>(null);
  const toastTimer = useRef<number | null>(null);

  const flash = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 3200);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setMe(await api.me());
      } catch {
        setMe(null);
      }
    })();
  }, []);

  const handlers = useCallback(
    () => ({
      onView: (v: View) => setView(v),
      onError: (msg: string) => flash(msg),
      onLeave: () => {
        sessionStorage.removeItem(TOKEN_KEY);
        conn.current = null;
        setView(null);
      },
    }),
    [flash],
  );

  // 刷新页面后自动接回上一桌
  useEffect(() => {
    if (!me) return;
    const tok = sessionStorage.getItem(TOKEN_KEY);
    if (!tok) return;
    let alive = true;
    void (async () => {
      for (let i = 0; i < 4; i++) {
        await sleep(400 + i * 600);
        if (!alive) return;
        try {
          const c = new Conn();
          await c.reconnect(tok, handlers());
          if (!alive) return;
          conn.current = c;
          return;
        } catch {
          /* 继续退避重试 */
        }
      }
      sessionStorage.removeItem(TOKEN_KEY);
      if (alive) flash('上次那桌已经散了');
    })();
    return () => {
      alive = false;
    };
  }, [me, handlers, flash]);

  // 有房间了就记住重连令牌
  useEffect(() => {
    if (!view) return;
    const tok = conn.current?.reconnectionToken;
    if (tok) sessionStorage.setItem(TOKEN_KEY, tok);
  }, [view]);

  const enter = async (
    code: string,
    opts?: { aiFill?: boolean; rules?: unknown; seats?: number },
  ): Promise<void> => {
    setJoinErr('');
    setJoining(true);
    const c = new Conn();
    try {
      // 空房号 = 开新房。不能用 joinOrCreate('')：filterBy(['code']) 会把所有空房号
      // 视作同一间，第二个人开桌就会挤进第一张桌子。
      if (code) await c.join({ code }, handlers());
      else
        await c.create(
          { aiFill: opts?.aiFill === true, rules: opts?.rules, seats: opts?.seats },
          handlers(),
        );
      conn.current = c;
    } catch (e) {
      const msg = (e as Error).message;
      setJoinErr(/seat|full|closed/i.test(msg) ? '这桌进不去了（人满或已散）' : msg);
    } finally {
      setJoining(false);
    }
  };

  const exit = (): void => {
    conn.current?.leave();
    conn.current = null;
    setView(null);
    sessionStorage.removeItem(TOKEN_KEY);
  };

  const logout = async (): Promise<void> => {
    exit();
    try {
      await api.logout();
    } catch {
      /* 忽略 */
    }
    setMe(null);
  };

  if (me === undefined) {
    return (
      <div className="center">
        <span className="hint">载入中…</span>
      </div>
    );
  }

  return (
    <>
      {me === null ? (
        <Auth onDone={(m) => setMe(m)} />
      ) : view ? (
        <Table view={view} send={(t, p) => conn.current?.send(t, p ?? {})} onExit={exit} />
      ) : (
        <Lobby me={me} onEnter={(code, opts) => void enter(code, opts)} onLogout={() => void logout()} />
      )}

      {joining && !view && (
        <div className="modal">
          <div className="modal-box" style={{ alignItems: 'center', textAlign: 'center' }}>
            <p style={{ margin: 0 }}>正在进桌…</p>
          </div>
        </div>
      )}

      {joinErr && !view && (
        <div className="modal" onClick={() => setJoinErr('')}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3>进不去</h3>
            <p style={{ margin: 0 }}>{joinErr}</p>
            <button className="primary" onClick={() => setJoinErr('')}>
              好
            </button>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
