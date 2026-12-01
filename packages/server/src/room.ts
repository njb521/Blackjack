/**
 * 21 点房间（Colyseus Room）。
 *
 * 同步策略：不使用 Colyseus 的共享 state 同步 —— 那会把**庄家暗牌**广播给全员，
 * 21 点就没得玩了。房间状态只存在于服务端内存，每次变化后为每个座位单独计算
 * 「可见视图」（view.ts），通过 private message 下发。客户端不发"判断"，只发"意图"。
 *
 * 鉴权：进房前必须已登录 —— onAuth 从 WS 握手携带的 cookie（或 join options.token，
 * 给脚本 / 测试用）验签，拿不到有效会话就拒绝入房。座位因此天然绑定账号，战绩才能落到人头上。
 *
 * 断线：非主动断开时座位保留 60 秒（allowReconnection），期间由托管按基本策略替打；
 * 超时才释放座位。座位映射按 sessionId 认人 —— 重连后服务端拿到的是新的 Client 实例。
 *
 * 计时器全部走 `arm()`：每次状态变化前先清掉上一个，避免"上一步的定时器在新阶段又响一次"
 * 这类最难查的竞态。
 */

import { Room, ServerError } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import type { AuthContext } from '@colyseus/core';
import {
  type GameRules,
  type HandAction,
  MAX_SEATS,
  Table,
  basicStrategy,
  clampSeats,
  isBlackjack,
  mulberry32,
  sanitizeRules,
} from '@ershiyi/rules';
import { buildView } from './view.ts';
import type { LogEntry, View } from './view.ts';
import { clearRoom, enterRoom, leaveRoom } from './presence.ts';
import { COOKIE_NAME, parseCookies, resolveSession } from './auth/session.ts';
import type { SessionUser } from './auth/session.ts';
import { createMatch, endMatch, recordHands } from './db.ts';
import type { HandResultInput } from './db.ts';

/** 人类掉线后的托管节奏：慢一点，既给人重连的时间，也不至于把牌桌卡死 */
const TAKEOVER_DELAY_MS = 4_000;
/** AI 动作节奏：像坐在对面想了一下 */
const AI_DELAY_MS = 900;
/** 庄家逐张翻牌的间隔（纯演出，不影响结果） */
const DEALER_STEP_MS = 650;
/** 断线后座位保留多久（秒） */
const RECONNECT_SEC = 60;
/** 结算后自动开下一轮的停顿 */
const NEXT_ROUND_MS = 6_000;
/** 发牌动画：从下注完成到第一次能操作 */
const DEAL_MS = 700;
/** 日志最多留多少条 */
const LOG_LIMIT = 40;

const AI_NAMES = ['AI·阿良', 'AI·小陈', 'AI·老王'];
/** AI 水平：1 = 完全按基本策略，越小越"手滑" */
const BOT_SKILL: Readonly<Record<string, number>> = {
  'AI·阿良': 1,
  'AI·小陈': 0.85,
  'AI·老王': 0.7,
};

/** 进房时挂在客户端上的账号 */
export interface SeatUser {
  id: number;
  username: string;
}

/** 客户端消息 */
interface BetMsg {
  bet: number;
}
interface ActMsg {
  hand: number;
  action: HandAction;
}
interface InsuranceMsg {
  take: boolean;
}

export class ErshiyiRoom extends Room {
  /** 默认 4 座；onCreate 里按建房参数改成 2（单挑）或 4 */
  override maxClients = MAX_SEATS;
  override autoDispose = false;

  private table!: Table;
  /** 这张桌子实际有几个座位（2 = 单挑，4 = 标准），四个并行数组的长度都按它来 */
  private seatCount = MAX_SEATS;
  private roomCode = '';
  /** 每个座位坐着的账号；AI 与空位为 null */
  private seatUsers: (SeatUser | null)[] = [];
  private seatClients: (Client | null)[] = [];
  /** 座位名（AI / 人 / 空位的显示名），与 seatUsers 平行 */
  private seatNames: string[] = [];
  private bots: boolean[] = [];
  private matchId: number | null = null;
  private log: LogEntry[] = [];
  private logSeq = 0;
  /** 房主座位：改了规则、叫 AI 补位之类的管理动作都认它 */
  private hostSeat = 0;
  /** 建房时是否允许 AI 补位 */
  private aiFill = false;
  /** 单人练习房：只留建房那一人 + AI，不计入排行榜的"跟人打" */
  private practice = false;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  override onCreate(options: Record<string, unknown>): void {
    this.roomCode =
      typeof options.code === 'string' && /^\d{6}$/.test(options.code) ? options.code : randomCode();
    this.practice = options.solo === true;
    this.aiFill = this.practice || options.aiFill === true;
    // 单挑桌：只开 2 个座位。座位数是建桌属性，不随房规变
    this.seatCount = clampSeats(options.seats ?? MAX_SEATS);
    this.maxClients = this.seatCount;

    const rules: GameRules = sanitizeRules(options.rules);
    // 种子只用于牌靴：同一个种子的牌序可复现，出问题能重放
    const seed = Math.floor(Math.random() * 2 ** 31);
    this.table = new Table({ rules, rng: mulberry32(seed), maxSeats: this.seatCount });
    this.seatUsers = Array.from({ length: this.seatCount }, () => null);
    this.seatClients = Array.from({ length: this.seatCount }, () => null);
    this.seatNames = Array.from({ length: this.seatCount }, () => '空位');
    this.bots = Array.from({ length: this.seatCount }, () => false);

    this.onMessage('bet', (client, msg) => this.handleBet(client, msg as BetMsg));
    this.onMessage('ready', (client, msg) => this.handleReady(client, msg as { ready?: boolean }));
    this.onMessage('deal', (client) => this.handleDeal(client));
    this.onMessage('act', (client, msg) => this.handleAct(client, msg as ActMsg));
    this.onMessage('insurance', (client, msg) => this.handleInsurance(client, msg as InsuranceMsg));
    this.onMessage('nextRound', (client) => this.handleNextRound(client));
    this.onMessage('fillAi', (client) => this.handleFillAi(client));
    this.onMessage('setRules', (client, msg) => this.handleSetRules(client, msg));
    this.onMessage('chat', (client, msg) => this.handleChat(client, msg));
    this.onMessage('rebuy', (client) => this.handleRebuy(client));
    this.onMessage('endMatch', (client) => this.handleEndMatch(client));
  }

  /**
   * 进房鉴权：会话来自 WS 握手的 cookie（浏览器自动带），脚本可用 options.token。
   * 未登录一律拒绝 —— 战绩必须挂在稳定账号上，游客座位会让记账变成糊涂账。
   */
  override onAuth(
    _client: Client,
    options: { token?: unknown } | undefined,
    ctx: AuthContext | undefined,
  ): SeatUser {
    const fromOptions = typeof options?.token === 'string' ? options.token : null;
    const fromCookie = parseCookies(ctx?.headers?.cookie)[COOKIE_NAME] ?? null;
    const user: SessionUser | null = resolveSession(fromOptions ?? fromCookie);
    if (!user) throw new ServerError(401, '请先登录再进房');
    return { id: user.id, username: user.username };
  }

  override onJoin(client: Client, _options?: unknown, auth?: SeatUser): void {
    const user = auth ?? null;
    if (!user) {
      client.send('error', { msg: '登录状态失效，请重新登录' });
      client.leave();
      return;
    }

    // 练习房只留给建房那一个人，别人用同一个房号挤不进来
    if (this.practice && this.seatClients.some((c) => c !== null)) {
      client.send('error', { msg: '这是单人练习房，点「单人练习」自己开一间' });
      client.leave();
      return;
    }
    // 同一账号不允许占两个座位（两个标签页），否则会重复记账
    const dup = this.seatUsers.findIndex((u) => u?.id === user.id);
    if (dup !== -1) {
      client.send('error', { msg: '这个账号已经在这个房间了，别开两个窗口' });
      client.leave();
      return;
    }

    // 局间可以顶掉 AI 的座位；牌局进行中不行 —— 那手牌已经发出去了
    const idle = this.table.phase === 'betting' || this.table.phase === 'settle' || this.table.phase === 'waiting';
    const seat = this.freeSeat(idle);
    if (seat === -1) {
      client.send('error', {
        msg: this.table.phase === 'waiting' || idle ? `房间满了（${this.seatCount} 人）` : '这一轮正在打，等打完再进来',
      });
      client.leave();
      return;
    }

    const wasBot = this.bots[seat];
    this.bots[seat] = false;
    this.seatClients[seat] = client;
    this.seatUsers[seat] = user;

    // 顶掉 AI 时，引擎里那张牌桌得先把它请走，否则座位名还是 AI 的
    if (wasBot) {
      try {
        this.table.vacate(seat);
      } catch {
        // 极端情况（AI 正打到一半）就保留名字，本轮结束后自然释放
      }
    }
    if (this.table.seats[seat].name === null) {
      this.table.sit(seat, user.username, this.table.rules.startChips, false);
    } else {
      this.table.seats[seat].name = user.username;
      this.table.seats[seat].bot = false;
      this.table.seats[seat].connected = true;
    }
    this.seatNames[seat] = user.username;

    // 第一个进来的人是房主
    if (this.table.seated().length === 0) this.hostSeat = seat;

    if (this.practice) this.fillBots(seat);
    this.push('system', this.seatNames[seat], wasBot ? `${user.username} 接管了 AI 的座位` : `${user.username} 入座`, seat);
    enterRoom(user.id, user.username, this.roomCode);
    this.syncSeats();
    this.pushAll();
    this.tick();
  }

  override onLeave(client: Client, consented: boolean): void {
    const seat = this.seatOf(client);
    if (seat === -1) return;
    this.seatClients[seat] = null;
    this.push('system', this.seatNames[seat], consented ? '离开了' : '断线，座位保留 60 秒', seat);
    this.pushAll();

    // 主动退出（或这个座位本来就是 AI）→ 立刻释放
    if (consented || this.bots[seat]) {
      this.releaseSeat(seat);
      return;
    }

    // 意外断线 → 保留座位等他回来，期间托管继续打
    void this.allowReconnection(client, RECONNECT_SEC).promise.then(
      (reconnected) => {
        this.seatClients[seat] = reconnected;
        this.push('system', this.seatNames[seat], '回来了', seat);
        this.pushAll();
        this.tick();
      },
      () => {
        this.push('system', this.seatNames[seat], '超时没回来，座位已释放', seat);
        this.releaseSeat(seat);
      },
    );
  }

  override onDispose(): void {
    this.disposed = true;
    this.clearTimer();
    if (this.matchId !== null) endMatch(this.matchId);
    clearRoom(this.roomCode);
  }

  // ── 座位管理 ─────────────────────────────────────────

  /** 空座，或（允许时）一个 AI 的座位 */
  private freeSeat(allowBotTakeover: boolean): number {
    const seat = this.table.freeSeat();
    if (seat !== null) return seat;
    if (!allowBotTakeover) return -1;
    const botSeat = this.bots.findIndex((b, i) => b && this.seatClients[i] === null);
    return botSeat;
  }

  private seatOf(client: Client): number {
    const direct = this.seatClients.indexOf(client);
    if (direct !== -1) return direct;
    return this.seatClients.findIndex((c) => c !== null && c.sessionId === client.sessionId);
  }

  /** 把 Table 的座位状态同步到房间侧的名字表（Table 只认名字，账号映射在这层） */
  private syncSeats(): void {
    for (const s of this.table.seats) {
      if (s.name === null) {
        this.seatNames[s.seat] = '空位';
        this.seatUsers[s.seat] = null;
      } else {
        this.seatNames[s.seat] = s.name;
      }
    }
  }

  private fillBots(humanSeat: number): void {
    for (let s = 0; s < this.seatCount; s++) {
      if (s === humanSeat || this.table.seats[s].name !== null) continue;
      this.seatBot(s);
    }
  }

  private seatBot(seat: number): void {
    const used = new Set(this.seatNames.filter((_, i) => this.bots[i]));
    const name = AI_NAMES.find((n) => !used.has(n)) ?? `AI·${seat + 1}号`;
    if (this.table.seats[seat].name !== null) {
      // 座位上还有名字（人刚走、名字还没清）：只换名字，别重复 sit
      this.table.seats[seat].name = name;
      this.table.seats[seat].bot = true;
    } else {
      this.table.sit(seat, name, this.table.rules.startChips, true);
    }
    this.bots[seat] = true;
    this.seatNames[seat] = name;
    this.seatUsers[seat] = null;
    this.push('system', name, '坐下了（AI）', seat);
  }

  /**
   * 座位彻底空出来。牌局进行中保留座位名，让托管把这一轮打完；
   * 局间如果房间开了 AI 补位，就把空位直接交给 AI —— 少一个人也能继续打。
   */
  private releaseSeat(seat: number): void {
    const who = this.seatUsers[seat];
    if (who) leaveRoom(who.id, this.roomCode);
    this.seatClients[seat] = null;
    this.bots[seat] = false;
    this.seatUsers[seat] = null;

    const st = this.table.seats[seat];
    const inPlay = st.hands.length > 0 && this.table.phase !== 'settle' && this.table.phase !== 'betting';
    if (!inPlay) {
      try {
        this.table.vacate(seat);
      } catch {
        // 牌局中离座会被引擎拒绝；这种时候保留座位名让托管收尾
      }
    }
    this.seatNames[seat] = this.table.seats[seat].name ?? '空位';

    // 练习房：人走了就没必要留着
    if (this.practice) {
      if (this.seatClients.every((c) => c === null)) {
        void this.disconnect();
        return;
      }
      this.pushAll();
      return;
    }

    // 联机房：局间空位自动补 AI
    const idle = this.table.phase === 'waiting' || this.table.phase === 'betting';
    if (this.aiFill && idle && this.seatClients.some((c) => c !== null)) {
      this.seatBot(seat);
    }
    this.syncSeats();
    this.pushAll();
    this.tick();
  }

  // ── 计时器 ───────────────────────────────────────────

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(ms: number, fn: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      fn();
    }, ms);
  }

  /**
   * 每次状态变化后调一次：决定「现在该自动做什么」。
   *
   * 这是整个房间唯一的推进器 —— 人类动作、AI 托管、庄家翻牌、自动开下一轮，
   * 全部由它在正确的时机安排下一个定时器。集中在一处，就不会出现
   * "两个地方都在安排 AI 动作，结果 AI 连摸两张牌"。
   */
  private tick(): void {
    if (this.disposed) return;
    const t = this.table;

    // 下注阶段：AI 和掉线的人自己下注、自己准备，否则人类永远等不到开局
    if (t.phase === 'betting') {
      this.clearTimer();
      const idle = t
        .seated()
        .find((s) => (this.bots[s.seat] || this.seatClients[s.seat] === null) && (!s.ready || s.bet < t.rules.minBet));
      if (idle) {
        this.arm(AI_DELAY_MS, () => {
          if (this.table.phase !== 'betting') return;
          try {
            if (this.table.seats[idle.seat].bet < this.table.rules.minBet) {
              this.table.setBet(idle.seat, this.table.rules.minBet);
            }
            this.table.readyUp(idle.seat, true);
          } catch {
            /* 这轮已经开不了局了 */
          }
          this.pushAll();
          this.tick();
        });
        return;
      }
      if (t.canDeal() && t.rules.betSeconds > 0) {
        this.arm(t.rules.betSeconds * 1000, () => this.dealNow());
      }
      return;
    }

    if (t.phase === 'settle') {
      this.arm(NEXT_ROUND_MS, () => this.nextRoundNow());
      return;
    }

    if (t.phase === 'insurance') {
      // 没表态的 AI 直接不买
      const pending = this.table.seats.find(
        (s) => s.inRound && !s.insuranceDecided && (this.bots[s.seat] || this.seatClients[s.seat] === null),
      );
      if (pending) {
        this.arm(AI_DELAY_MS, () => {
          if (this.table.phase !== 'insurance') return;
          try {
            this.table.decideInsurance(pending.seat, this.botWantsInsurance(pending.seat));
          } catch {
            /* 已经表过态了 */
          }
          this.pushAll();
          this.tick();
        });
      } else {
        this.clearTimer();
      }
      return;
    }

    if (t.phase === 'playing') {
      const turn = t.turn();
      if (!turn) {
        this.clearTimer();
        return;
      }
      const isBot = this.bots[turn.seat];
      const offline = this.seatClients[turn.seat] === null;
      if (!isBot && !offline) {
        this.clearTimer(); // 等人类动手
        return;
      }
      const delay = isBot ? AI_DELAY_MS : TAKEOVER_DELAY_MS;
      this.arm(delay, () => this.autoAct(turn.seat, turn.hand));
      return;
    }

    if (t.phase === 'dealer') {
      this.arm(DEALER_STEP_MS, () => {
        if (this.table.phase !== 'dealer') return;
        const more = this.table.dealerStep();
        this.pushAll();
        if (more) this.tick();
        else this.finishDealerNow();
      });
      return;
    }

    this.clearTimer();
  }

  // ── 消息处理 ─────────────────────────────────────────

  private guard(client: Client): number {
    const seat = this.seatOf(client);
    if (seat === -1) client.send('error', { msg: '你不在这个房间的座位上' });
    return seat;
  }

  private handleBet(client: Client, msg: BetMsg): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    try {
      this.table.setBet(seat, Number(msg?.bet ?? 0));
    } catch (e) {
      client.send('error', { msg: (e as Error).message });
      return;
    }
    this.pushAll();
    this.tick();
  }

  private handleReady(client: Client, msg: { ready?: boolean }): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    try {
      this.table.readyUp(seat, msg?.ready !== false);
    } catch (e) {
      client.send('error', { msg: (e as Error).message });
      return;
    }
    this.pushAll();
    this.tick();
  }

  /** 房主点「开始」：等不了别人了，直接发牌 */
  private handleDeal(client: Client): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    if (this.table.phase !== 'betting') {
      client.send('error', { msg: '现在不是下注阶段' });
      return;
    }
    if (!this.table.canDeal()) {
      client.send('error', { msg: '还有人没准备好，或者没人下注' });
      return;
    }
    this.dealNow();
  }

  private handleAct(client: Client, msg: ActMsg): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    const hand = Number(msg?.hand ?? 0);
    const action = msg?.action;
    if (!isHandAction(action)) {
      client.send('error', { msg: '动作不合法' });
      return;
    }
    try {
      this.table.act(seat, hand, action);
    } catch (e) {
      client.send('error', { msg: (e as Error).message });
      return;
    }
    this.afterAct();
  }

  private handleInsurance(client: Client, msg: InsuranceMsg): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    try {
      this.table.decideInsurance(seat, msg?.take === true);
    } catch (e) {
      client.send('error', { msg: (e as Error).message });
      return;
    }
    this.pushAll();
    if (this.table.phase === 'settle') this.afterSettle();
    else this.tick();
  }

  private handleNextRound(client: Client): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    if (this.table.phase !== 'settle') return;
    this.nextRoundNow();
  }

  private handleFillAi(client: Client): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    if (seat !== this.hostSeat) {
      client.send('error', { msg: '只有房主能叫 AI 补位' });
      return;
    }
    if (this.table.phase !== 'betting' && this.table.phase !== 'waiting') {
      client.send('error', { msg: '这一轮已经在打了' });
      return;
    }
    const empties = this.table.seats.filter((s) => s.name === null).length;
    if (empties === 0) {
      client.send('error', { msg: '人都到齐了，直接准备就行' });
      return;
    }
    for (let s = 0; s < this.seatCount; s++) {
      if (this.table.seats[s].name === null) this.seatBot(s);
    }
    this.push('system', '房主', `叫了 ${empties} 个 AI 补位`, seat);
    this.syncSeats();
    this.pushAll();
    // AI 坐下就该自己下注 —— 交给推进器，不要在这里直接动牌桌
    this.tick();
  }

  private handleSetRules(client: Client, msg: unknown): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    if (seat !== this.hostSeat) {
      client.send('error', { msg: '只有房主能改规则' });
      return;
    }
    if (this.table.phase !== 'betting' && this.table.phase !== 'waiting') {
      client.send('error', { msg: '牌局进行中不能改规则' });
      return;
    }
    const next = sanitizeRules((msg as { rules?: unknown })?.rules ?? msg);
    // 规则变了就该重新确认一遍：否则有人按旧的注额下限下了注、
    // 房主把下限调到 50，这一轮就会以不合规的注额开出去。
    Object.assign(this.table.rules, next);
    for (const s of this.table.seats) s.ready = false;
    this.push('system', '房主', '修改了规则，请重新准备', seat);
    this.pushAll();
    // AI 座位不需要人点准备，交给推进器自己重新准备
    this.tick();
  }

  private handleChat(client: Client, msg: unknown): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    const raw = (msg as { text?: unknown })?.text;
    if (typeof raw !== 'string') return;
    const text = raw.trim().slice(0, 200);
    if (!text) return;
    this.push('chat', this.seatNames[seat], text, seat);
    this.pushAll();
  }

  /** 破产补筹码：只能在自己没参与本轮时补 */
  private handleRebuy(client: Client): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    const st = this.table.seats[seat];
    if (st.inRound) {
      client.send('error', { msg: '这一轮打完了再补筹码' });
      return;
    }
    if (st.chips >= this.table.rules.minBet) {
      client.send('error', { msg: '筹码还够，不用补' });
      return;
    }
    st.chips = this.table.rules.startChips;
    this.push('system', this.seatNames[seat], `补了 ${this.table.rules.startChips} 筹码`, seat);
    this.pushAll();
  }

  private handleEndMatch(client: Client): void {
    const seat = this.guard(client);
    if (seat === -1) return;
    if (seat !== this.hostSeat) {
      client.send('error', { msg: '只有房主能结束牌桌' });
      return;
    }
    this.push('system', '房主', '结束了牌桌', seat);
    if (this.matchId !== null) endMatch(this.matchId);
    this.matchId = null;
    this.pushAll();
  }

  // ── 推进 ─────────────────────────────────────────────

  private dealNow(): void {
    try {
      this.table.deal();
    } catch (e) {
      this.broadcastError((e as Error).message);
      return;
    }
    if (this.matchId === null) {
      this.matchId = createMatch(
        this.roomCode,
        JSON.stringify(this.table.rules),
        Math.floor(Math.random() * 2 ** 31),
      );
    }
    this.pushAll();
    if (this.table.phase === 'playing') this.arm(DEAL_MS, () => this.tick());
    else this.tick();
  }

  private afterAct(): void {
    this.pushAll();
    if (this.table.phase === 'dealer') {
      // 玩家都打完了，庄家开始逐张翻
      this.arm(DEALER_STEP_MS, () => {
        if (this.table.phase !== 'dealer') return;
        const more = this.table.dealerStep();
        this.pushAll();
        if (more) this.tick();
        else this.finishDealerNow();
      });
      return;
    }
    if (this.table.phase === 'settle') this.afterSettle();
    else this.tick();
  }

  private finishDealerNow(): void {
    if (this.table.phase !== 'dealer') return;
    this.table.finishDealer();
    this.afterSettle();
  }

  /** 结算：落库 + 广播 */
  private afterSettle(): void {
    this.persistRound();
    this.pushAll();
    this.tick();
  }

  private nextRoundNow(): void {
    if (this.table.phase !== 'settle') return;
    this.table.nextRound();
    // 换靴了要说一声，否则玩家会以为牌发得不对
    if (this.table.shoeChanged) this.push('system', '系统', '已重新洗牌', -1);
    this.pushAll();
    this.tick();
  }

  /** 托管 / AI 走一步 */
  private autoAct(seat: number, hand: number): void {
    const t = this.table;
    if (t.phase !== 'playing') return;
    const turn = t.turn();
    if (!turn || turn.seat !== seat || turn.hand !== hand) return;

    const st = t.seats[seat];
    const h = st.hands[hand];
    if (!h) return;

    let action: HandAction;
    const base = basicStrategy(
      {
        cards: h.cards,
        bet: h.bet,
        bankroll: st.chips,
        fromSplit: h.fromSplit,
        splitAces: h.splitAces,
        splits: st.splitCount,
        rules: t.rules,
      },
      t.dealerUp(),
    );
    // AI 有手艺差异：按概率手滑成"要牌"（这就是为什么会输）
    const skill = BOT_SKILL[this.seatNames[seat]] ?? 0.8;
    action = this.bots[seat] && Math.random() > skill ? 'hit' : base;

    const legal = t.legalFor(seat, hand);
    if (!legal.includes(action)) action = legal.includes('hit') ? 'hit' : (legal[0] ?? 'stand');

    try {
      t.act(seat, hand, action);
    } catch {
      try {
        t.act(seat, hand, 'stand');
      } catch {
        return;
      }
    }
    this.push('system', this.seatNames[seat], actionLabel(action), seat);
    this.afterAct();
  }

  private botWantsInsurance(seat: number): boolean {
    // AI 只在明牌是 A 且自己手里没有 21 点时买 —— 基本策略的简化版
    const st = this.table.seats[seat];
    if (!st.inRound) return false;
    return !isBlackjack(st.hands[0].cards);
  }

  // ── 广播 ─────────────────────────────────────────────

  private push(kind: LogEntry['kind'], name: string, text: string, seat: number): void {
    this.logSeq += 1;
    this.log.push({ seq: this.logSeq, kind, name, text, seat });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }

  private broadcastError(msg: string): void {
    for (const c of this.seatClients) if (c) c.send('error', { msg });
  }

  /** 给每个客户端发它自己的那份视图 */
  private pushAll(): void {
    const shoeLeft = this.table.shoe.cards.length;
    for (let seat = 0; seat < this.seatCount; seat++) {
      const client = this.seatClients[seat];
      if (!client) continue;
      const view: View = buildView(this.table, seat, this.roomCode, {
        log: this.log,
        shoeLeft,
        hostSeat: this.hostSeat,
      });
      client.send('view', view);
    }
  }

  private persistRound(): void {
    const round = this.table.lastRound;
    if (!round || this.matchId === null) return;
    const rows: HandResultInput[] = [];
    for (const s of round.seats) {
      const user = this.seatUsers[s.seat];
      if (!user) continue; // AI / 已离开的人不进库
      const main = s.hands[0];
      rows.push({
        matchId: this.matchId,
        roundNo: round.round,
        userId: user.id,
        seat: s.seat,
        delta: s.delta,
        wagered: s.hands.reduce((sum, h) => sum + h.bet, 0),
        result: main?.result ?? 'push',
        bet: main?.bet ?? 0,
      });
    }
    try {
      recordHands(this.matchId, round.round, rows);
    } catch (e) {
      // 记账失败不该把牌局卡死：玩家已经打完了这一轮
      console.error('[room] 记账失败', e);
    }
  }
}

function isHandAction(v: unknown): v is HandAction {
  return v === 'hit' || v === 'stand' || v === 'double' || v === 'split' || v === 'surrender';
}

const ACTION_TEXT: Readonly<Record<HandAction, string>> = {
  hit: '要牌',
  stand: '停牌',
  double: '加倍',
  split: '分牌',
  surrender: '投降',
};

function actionLabel(a: HandAction): string {
  return ACTION_TEXT[a];
}

/** 6 位数字房号 */
function randomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) code += Math.floor(Math.random() * 10);
  return code.startsWith('0') ? `1${code.slice(1)}` : code;
}
