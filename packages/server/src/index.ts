/**
 * HTTP + WebSocket 服务入口。
 *
 * 一个端口同时提供三件事：/api/* 账号接口、/ws WebSocket 房间、以及打包好的前端静态文件。
 * 局域网里用 `npm start` 起来，别人打开 http://<你的IP>:3000 就能玩 —— 不用另开一个前端服务器。
 */

import './quiet.ts';

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { Server } from '@colyseus/core';

import { handleApi } from './api.ts';
import { openDb } from './db.ts';
import { sessionSecret } from './auth/session.ts';
import { ErshiyiRoom } from './room.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const WEB_DIST = join(HERE, '..', '..', 'web', 'dist');
const PORT = Number(process.env.PORT ?? 3000);

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * 静态文件。带扩展名且不存在就是 404（别把一个丢了的 .js 回成 index.html，
 * 那样浏览器会报 "Unexpected token '<'" 这种莫名其妙的错）；
 * 无扩展名的路径一律 SPA fallback 到 index.html。
 */
function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end('method not allowed');
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end('bad url');
    return;
  }
  // 目录穿越：先拒掉含 .. 的路径，再做 normalize，双保险
  if (pathname.includes('..')) {
    res.writeHead(400).end('bad path');
    return;
  }

  const rel = normalize(pathname).replace(/^[\\/]+/, '');
  const file = resolve(WEB_DIST, rel);

  if (!file.startsWith(resolve(WEB_DIST))) {
    res.writeHead(403).end('forbidden');
    return;
  }

  const hasExt = extname(file) !== '';
  const target = hasExt ? file : join(WEB_DIST, 'index.html');

  if (!existsSync(target) || !statSync(target).isFile()) {
    if (hasExt) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('前端还没打包：先在项目根目录跑 npm run build');
    return;
  }

  const body = readFileSync(target);
  const type = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream';
  // 带 hash 的静态资源可以长缓存，index.html 绝不行（否则发版后用户永远拿到旧的）
  const cache = target.endsWith('index.html')
    ? 'no-cache'
    : 'public, max-age=31536000, immutable';
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': cache,
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);
}

export function createApp(): ReturnType<typeof createServer> {
  const httpServer = createServer((req, res) => {
    void (async () => {
      try {
        if (await handleApi(req, res)) return;
        serveStatic(req, res);
      } catch (e) {
        console.error('[http]', req.method, req.url, e);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('服务器出错了');
      }
    })();
  });

  const gameServer = new Server({
    transport: new WebSocketTransport({ server: httpServer }),
  });

  // filterBy(['code']) 不能省：否则不同房号的人会挤进同一个房间
  gameServer.define('ershiyi', ErshiyiRoom).filterBy(['code']);

  return httpServer;
}

function printLanHint(port: number): void {
  const lines: string[] = [`  本机   http://localhost:${port}`];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) lines.push(`  局域网 http://${ni.address}:${port}`);
    }
  }
  console.log(`\n21 点牌桌已开：\n${lines.join('\n')}\n`);
}

function main(): void {
  // 先把库和密钥准备好：任何一个失败，都应该在 listen 之前就炸掉
  openDb();
  sessionSecret();

  const httpServer = createApp();
  httpServer.listen(PORT, () => {
    printLanHint(PORT);
    if (!existsSync(join(WEB_DIST, 'index.html'))) {
      console.log('提示：还没找到前端产物，先在项目根目录跑 npm run build\n');
    }
  });
}

main();
