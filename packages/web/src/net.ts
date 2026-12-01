/**
 * 房间连接的薄封装：客户端只认两件事 ——
 *   1) 服务端推 'view'（完整快照），本地每次整份替换；
 *   2) 本地发 'intent'（下注 / 要牌 / 停牌…），服务端校验后才改状态。
 *
 * 没有客户端预测，也就不存在"预测错了要回滚"的问题 —— 21 点每步都要等服务器
 * 决定下一张牌，本来就快不起来，这点延迟无感。
 */

import { Client } from 'colyseus.js';
import type { Room } from 'colyseus.js';
import type { View } from './view.ts';

/** 开发时前端跑在 5173，后端在 3000；打包后同源。 */
function endpoint(): string {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const host = location.port === '5173' ? `${location.hostname}:3000` : location.host;
  return `${proto}${host}`;
}

export interface JoinOptions {
  code: string;
  solo?: boolean;
  aiFill?: boolean;
  rules?: unknown;
  /** 座位数：2 = 单挑，4 = 标准桌（省略按服务端默认 4） */
  seats?: number;
}

/** 房号：6 位数字，首位不为 0（方便口头报数，也不会被当成数字截断） */
function randomCode(): string {
  return String(1 + Math.floor(Math.random() * 9)) + String(Math.floor(Math.random() * 100000)).padStart(5, '0');
}

export interface Handlers {
  onView: (v: View) => void;
  onError: (msg: string) => void;
  onLeave: (code: number) => void;
}

export class Conn {
  private client: Client;
  private room: Room | null = null;

  constructor() {
    this.client = new Client(endpoint());
  }

  get reconnectionToken(): string | null {
    return this.room?.reconnectionToken ?? null;
  }

  /** 按房号进房；房号不存在就新建（房号由调用方给足 6 位） */
  async join(opts: JoinOptions, h: Handlers): Promise<void> {
    // 登录态走 WS 握手携带的 httpOnly cookie，这里不需要（也不该）传 token
    const room = await this.client.joinOrCreate('ershiyi', opts);
    this.bind(room, h);
  }

  /**
   * 开新桌。房号必须由客户端生成并显式带上：`filterBy(['code'])` 是按 code 匹配房间的，
   * 传空的话第二个人开桌会因为"code 相同（都是空）"被塞进第一张桌子。
   *
   * 用 create 而不是 joinOrCreate：万一同一个号已经被占了，create 会报错，
   * 换一个号重试就行 —— 而 joinOrCreate 会安静地把你塞进别人的房间。
   */
  async create(opts: { aiFill?: boolean; rules?: unknown; seats?: number }, h: Handlers): Promise<void> {
    let lastErr: unknown = null;
    for (let i = 0; i < 6; i++) {
      const code = randomCode();
      try {
        const room = await this.client.create('ershiyi', { ...opts, code });
        this.bind(room, h);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('开房失败，请重试');
  }

  async reconnect(token: string, h: Handlers): Promise<void> {
    const room = await this.client.reconnect(token);
    this.bind(room, h);
  }

  private bind(room: Room, h: Handlers): void {
    this.room = room;
    room.onMessage('view', (v: View) => h.onView(v));
    room.onMessage('error', (e: { msg?: string }) => h.onError(e?.msg ?? '出错了'));
    room.onLeave((code: number) => {
      this.room = null;
      h.onLeave(code);
    });
  }

  send(type: string, payload: Record<string, unknown> = {}): void {
    this.room?.send(type, payload);
  }

  leave(): void {
    const room = this.room;
    this.room = null;
    try {
      room?.leave();
    } catch {
      /* 已经断了就算了 */
    }
  }
}
