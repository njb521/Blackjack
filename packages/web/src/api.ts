/**
 * 账号接口的薄封装。服务端所有错误都是 `{ error: "人话" }`，这里统一抛成 Error，
 * 界面直接显示 message —— 不需要在组件里再判断状态码。
 */

export interface Stats {
  netChips: number;
  hands: number;
  wins: number;
  losses: number;
  pushes: number;
  blackjacks: number;
  busts: number;
  bestWin: number;
  winRate: number;
}

export interface PresenceRow {
  id: number;
  username: string;
  status: 'lobby' | 'playing';
  roomCode: string | null;
  onlineSince: number;
}

export interface Me {
  user: { id: number; username: string };
  stats: Stats;
}

export interface NameCheck {
  available: boolean;
  reason?: 'invalid' | 'taken';
  error?: string;
}

export interface HistoryRow {
  id: number;
  round_no: number;
  room_code: string;
  result: string;
  bet: number;
  wagered: number;
  delta: number;
  created_at: number;
  seat: number;
}

export interface BoardRow {
  username: string;
  net_chips: number;
  hands: number;
  wins: number;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  if (res.status === 204) return undefined as T;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* 空响应 */
  }
  if (!res.ok) {
    const msg = (body as { error?: string } | null)?.error ?? `请求失败（${res.status}）`;
    throw new Error(msg);
  }
  return body as T;
}

export const api = {
  me: (): Promise<Me> => call<Me>('/api/me'),
  register: (username: string, password: string): Promise<Me> =>
    call<Me>('/api/register', { method: 'POST', body: JSON.stringify({ username, password }) }),
  login: (username: string, password: string): Promise<Me> =>
    call<Me>('/api/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: (): Promise<void> => call<void>('/api/logout', { method: 'POST' }),
  /** 注册页边打边查：这个用户名能不能用 */
  checkUsername: (name: string): Promise<NameCheck> =>
    call<NameCheck>(`/api/username-available?name=${encodeURIComponent(name)}`),
  history: (limit = 50): Promise<{ rows: HistoryRow[] }> =>
    call<{ rows: HistoryRow[] }>(`/api/history?limit=${limit}`),
  leaderboard: (limit = 20): Promise<{ rows: BoardRow[] }> =>
    call<{ rows: BoardRow[] }>(`/api/leaderboard?limit=${limit}`),
  /** 谁在线；这次请求本身也是心跳 */
  presence: (): Promise<{ rows: PresenceRow[] }> => call<{ rows: PresenceRow[] }>('/api/presence'),
  changePassword: (oldPassword: string, newPassword: string): Promise<Me> =>
    call<Me>('/api/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword, newPassword }),
    }),
  resetStats: (): Promise<Me> => call<Me>('/api/stats/reset', { method: 'POST' }),
};
