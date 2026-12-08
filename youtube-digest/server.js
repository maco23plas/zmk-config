#!/usr/bin/env node
/** ローカル実行用のサーバ。public/ を配り、/api/* をハンドラに渡すだけ。 */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleDigest, handleHealth, handleHistory } from './lib/handler.js';
import { describeSetup } from './lib/transcript.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');

// .env を読む（無くてもよい）
try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* 無ければ環境変数のみ */ }

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  try {
    if (path === '/api/digest') {
      if (req.method !== 'POST') return text(res, 405, 'POST only');
      return await handleDigest(req, res);
    }
    if (path === '/api/health') return await handleHealth(req, res);
    if (path === '/api/history') return await handleHistory(req, res);
    if (path.startsWith('/api/')) return text(res, 404, 'not found');
    return await serveStatic(path, res);
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) text(res, 500, 'internal error');
    else if (!res.writableEnded) res.end();
  }
});

async function serveStatic(path, res) {
  // 先に正規化して、public/ の外に出る経路を落とす
  const rel = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, '');
  let file = join(PUBLIC, rel === '/' || rel === '\\' ? 'index.html' : rel);
  if (!file.startsWith(PUBLIC)) return text(res, 403, 'forbidden');

  let info = await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    file = join(file, 'index.html');
    info = await stat(file).catch(() => null);
  }
  if (!info) {
    // 未知のパスは SPA として index.html を返す
    file = join(PUBLIC, 'index.html');
    info = await stat(file).catch(() => null);
    if (!info) return text(res, 404, 'not found');
  }

  res.writeHead(200, {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': 'no-cache',
  });
  createReadStream(file).pipe(res);
}

function text(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}

const port = Number(process.env.PORT || 3000);
server.listen(port, async () => {
  const s = await describeSetup();
  console.log(`\n  YouTube Digest  →  http://localhost:${port}\n`);
  console.log(`  字幕の取得元 : ${s.active ?? '未設定（セットアップが必要）'}`);
  console.log(`  yt-dlp       : ${s.ytdlp ? 'あり' : 'なし'}`);
  console.log(`  外部API      : ${s.supadata ? 'キーあり' : 'キーなし'}`);
  console.log(`  音声文字起こし: ${s.whisperFallback ? '有効' : '無効'}`);
  console.log(`  Claude       : ${s.anthropicKey ? 'APIキーあり' : 'キー未設定（ant auth login でも可）'}`);
  if (!s.active) console.log('\n  → `npm run doctor` で足りないものを確認できます。');
  console.log('');
});
