/**
 * 数据层：SQLite（`node:sqlite`，Node 22 内置）。
 *
 * 为什么用内置 SQLite 而不是 better-sqlite3 / Prisma：这是朋友局级别的数据量，
 * 一个进程一个库文件足够；内置模块免去 Windows 上的原生编译，`npm i` 之后直接能跑。
 *
 * 落盘位置：<repo>/data/ershiyi.db（可用 ERSHIYI_DATA_DIR 覆盖，测试用临时目录隔离）。
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

export const DATA_DIR = process.env.ERSHIYI_DATA_DIR ?? join(HERE, '..', '..', '..', 'data');
export const DB_FILE = join(DATA_DIR, 'ershiyi.db');

/** 当前 schema 版本，递增即触发迁移 */
const SCHEMA_VERSION = 1;

export interface UserRow {
  id: number;
  username: string;
  pass_hash: string;
  token_version: number;
  created_at: number;
  last_login: number | null;
}

export interface StatsRow {
  user_id: number;
  /** 累计净盈亏（筹码） */
  net_chips: number;
  /** 打过的**手**数（一手 = 一次结算），不是"局数" */
  hands: number;
  wins: number;
  losses: number;
  pushes: number;
  blackjacks: number;
  busts: number;
  /** 最大单局盈利 */
  best_win: number;
  updated_at: number;
}

export interface HandResultInput {
  matchId: number;
  roundNo: number;
  userId: number;
  seat: number;
  /** 本轮净盈亏 */
  delta: number;
  /** 押注总额（含加倍/分牌后的总额） */
  wagered: number;
  /** 本轮的结局：以主手（第一手）的结果为准 */
  result: string;
  bet: number;
}

let db: DatabaseSync | null = null;

export function openDb(file = DB_FILE): DatabaseSync {
  if (db) return db;
  mkdirSync(DATA_DIR, { recursive: true });
  const conn = new DatabaseSync(file);
  conn.exec('PRAGMA journal_mode = WAL');
  conn.exec('PRAGMA foreign_keys = ON');
  conn.exec('PRAGMA busy_timeout = 3000');
  migrate(conn);
  db = conn;
  return conn;
}

export function getDb(): DatabaseSync {
  return db ?? openDb();
}

export function closeDb(): void {
  db?.close();
  db = null;
}

function migrate(conn: DatabaseSync): void {
  const row = conn.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const version = Number(row?.user_version ?? 0);
  if (version >= SCHEMA_VERSION) return;

  if (version < 1) {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id            INTEGER PRIMARY KEY,
        username      TEXT UNIQUE NOT NULL COLLATE NOCASE,
        pass_hash     TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        last_login    INTEGER
      );

      -- 一场「牌桌」= 一个房间从开局到关闭。rules_json 记下当时的规则，
      -- 否则以后改了默认值，历史记录的盈亏就再也解释不清了。
      CREATE TABLE IF NOT EXISTS matches (
        id         INTEGER PRIMARY KEY,
        room_code  TEXT NOT NULL,
        rules_json TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at   INTEGER,
        seed       INTEGER NOT NULL
      );

      -- 一手牌一行。delta 是净盈亏，wagered 是这手的押注总额。
      CREATE TABLE IF NOT EXISTS hand_results (
        id         INTEGER PRIMARY KEY,
        match_id   INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        round_no   INTEGER NOT NULL,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seat       INTEGER NOT NULL,
        result     TEXT NOT NULL,
        bet        INTEGER NOT NULL DEFAULT 0,
        wagered    INTEGER NOT NULL DEFAULT 0,
        delta      INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_hand_user ON hand_results(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_hand_match ON hand_results(match_id, round_no);

      CREATE TABLE IF NOT EXISTS user_stats (
        user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        net_chips  INTEGER NOT NULL DEFAULT 0,
        hands      INTEGER NOT NULL DEFAULT 0,
        wins       INTEGER NOT NULL DEFAULT 0,
        losses     INTEGER NOT NULL DEFAULT 0,
        pushes     INTEGER NOT NULL DEFAULT 0,
        blackjacks INTEGER NOT NULL DEFAULT 0,
        busts      INTEGER NOT NULL DEFAULT 0,
        best_win   INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    conn.exec('PRAGMA user_version = 1');
  }
}

export const nowSec = (): number => Math.floor(Date.now() / 1000);

/** 事务包装：异常时回滚 */
function tx<T>(conn: DatabaseSync, fn: () => T): T {
  conn.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    conn.exec('COMMIT');
    return out;
  } catch (e) {
    conn.exec('ROLLBACK');
    throw e;
  }
}

const num = (v: unknown): number => Number(v ?? 0);

// ── 用户 ────────────────────────────────────────────────

export function usernameTaken(username: string): boolean {
  const row = getDb().prepare('SELECT 1 AS hit FROM users WHERE username = ?').get(username);
  return row !== undefined;
}

/** 创建用户；重名时返回 null（靠 UNIQUE 约束兜底并发注册） */
export function createUser(username: string, passHash: string): UserRow | null {
  const conn = getDb();
  const ts = nowSec();
  try {
    const info = conn
      .prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)')
      .run(username, passHash, ts);
    const id = num(info.lastInsertRowid);
    conn.prepare('INSERT INTO user_stats (user_id, updated_at) VALUES (?, ?)').run(id, ts);
    return findUserById(id);
  } catch (e) {
    if (String((e as Error).message).includes('UNIQUE')) return null;
    throw e;
  }
}

export function findUserByName(username: string): UserRow | null {
  const row = getDb()
    .prepare(
      'SELECT id, username, pass_hash, token_version, created_at, last_login FROM users WHERE username = ?',
    )
    .get(username);
  return (row as UserRow | undefined) ?? null;
}

export function findUserById(id: number): UserRow | null {
  const row = getDb()
    .prepare(
      'SELECT id, username, pass_hash, token_version, created_at, last_login FROM users WHERE id = ?',
    )
    .get(id);
  return (row as UserRow | undefined) ?? null;
}

export function touchLogin(id: number): void {
  getDb().prepare('UPDATE users SET last_login = ? WHERE id = ?').run(nowSec(), id);
}

/** 改密码：pass_hash 换掉 + token_version 自增 → 所有旧会话立刻失效 */
export function changePassword(id: number, passHash: string): void {
  getDb()
    .prepare('UPDATE users SET pass_hash = ?, token_version = token_version + 1 WHERE id = ?')
    .run(passHash, id);
}

// ── 牌局记录 ────────────────────────────────────────────

export function createMatch(roomCode: string, rulesJson: string, seed: number): number {
  const info = getDb()
    .prepare('INSERT INTO matches (room_code, rules_json, started_at, seed) VALUES (?, ?, ?, ?)')
    .run(roomCode, rulesJson, nowSec(), seed);
  return num(info.lastInsertRowid);
}

export function endMatch(matchId: number): void {
  getDb().prepare('UPDATE matches SET ended_at = ? WHERE id = ?').run(nowSec(), matchId);
}

/**
 * 落一手牌的结果并更新聚合统计。
 *
 * 放在一个事务里：否则中途崩溃会出现「有明细没统计」的状态，
 * 而统计是**累加**的 —— 重放一次明细就重复计一次，很难修。
 */
export function recordHands(matchId: number, roundNo: number, rows: HandResultInput[]): void {
  if (rows.length === 0) return;
  const conn = getDb();
  const ts = nowSec();
  tx(conn, () => {
    const ins = conn.prepare(
      'INSERT INTO hand_results (match_id, round_no, user_id, seat, result, bet, wagered, delta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const upd = conn.prepare(`
      UPDATE user_stats SET
        net_chips  = net_chips + ?,
        hands      = hands + 1,
        wins       = wins + ?,
        losses     = losses + ?,
        pushes     = pushes + ?,
        blackjacks = blackjacks + ?,
        busts      = busts + ?,
        best_win   = MAX(best_win, ?),
        updated_at = ?
      WHERE user_id = ?
    `);
    for (const r of rows) {
      ins.run(matchId, roundNo, r.userId, r.seat, r.result, r.bet, r.wagered, r.delta, ts);
      upd.run(
        r.delta,
        r.result === 'win' || r.result === 'blackjack' ? 1 : 0,
        r.result === 'lose' || r.result === 'bust' || r.result === 'surrender' ? 1 : 0,
        r.result === 'push' ? 1 : 0,
        r.result === 'blackjack' ? 1 : 0,
        r.result === 'bust' ? 1 : 0,
        r.delta,
        ts,
        r.userId,
      );
    }
  });
}

export function getStats(userId: number): StatsRow | null {
  const row = getDb()
    .prepare(
      'SELECT user_id, net_chips, hands, wins, losses, pushes, blackjacks, busts, best_win, updated_at FROM user_stats WHERE user_id = ?',
    )
    .get(userId);
  return (row as StatsRow | undefined) ?? null;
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

export function getHistory(userId: number, limit = 50): HistoryRow[] {
  return getDb()
    .prepare(
      `SELECT h.id, h.round_no, m.room_code, h.result, h.bet, h.wagered, h.delta, h.created_at, h.seat
         FROM hand_results h JOIN matches m ON m.id = h.match_id
        WHERE h.user_id = ?
        ORDER BY h.id DESC
        LIMIT ?`,
    )
    .all(userId, Math.min(200, Math.max(1, limit))) as unknown as HistoryRow[];
}

export interface LeaderRow {
  username: string;
  net_chips: number;
  hands: number;
  wins: number;
}

/** 排行榜：至少打过 20 手的才上榜，避免"打一手赢了就第一" */
export function getLeaderboard(limit = 20): LeaderRow[] {
  return getDb()
    .prepare(
      `SELECT u.username, s.net_chips, s.hands, s.wins
         FROM user_stats s JOIN users u ON u.id = s.user_id
        WHERE s.hands >= 20
        ORDER BY s.net_chips DESC
        LIMIT ?`,
    )
    .all(Math.min(100, Math.max(1, limit))) as unknown as LeaderRow[];
}

/** 清空战绩（测试与"我想重来"用） */
export function resetStats(userId: number): void {
  getDb()
    .prepare(
      `UPDATE user_stats SET net_chips=0, hands=0, wins=0, losses=0, pushes=0,
       blackjacks=0, busts=0, best_win=0, updated_at=? WHERE user_id=?`,
    )
    .run(nowSec(), userId);
  getDb().prepare('DELETE FROM hand_results WHERE user_id = ?').run(userId);
}
