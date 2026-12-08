/**
 * 共有相手が「自分の Claude Code 契約」で使う設定（USER_TOKENS=required）の通し試験。
 * 偽 CLI が受け取った環境を要約に埋めて返すので、
 * 誰のアカウントで動いたか・サーバの資格情報が漏れていないかを実際に検査できる。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstreams } from './fake-upstreams.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'oat01-fake-user-token-zzzzzzzzzzzzzzzz-9876';

let fake, child, base, cacheDir;

before(async () => {
  fake = await startFakeUpstreams();
  cacheDir = await mkdtemp(join(tmpdir(), 'ytd-tok-cache-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;

  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      TRANSCRIPT_PROVIDER: 'supadata',
      SUPADATA_API_KEY: 'test-key',
      SUPADATA_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
      CACHE_DIR: cacheDir,
      SUMMARY_PROVIDER: 'claude-code',
      CLAUDE_CLI_PATH: join(ROOT, 'test/fake-claude-cli.sh'),
      USER_TOKENS: 'required',
      // サーバ側の資格情報。利用者トークン使用時はこれらが消えているべき。
      ANTHROPIC_API_KEY: 'sk-ant-server-should-not-leak',
      ANTHROPIC_AUTH_TOKEN: 'server-auth-should-not-leak',
    },
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitFor(`${base}/api/health`);
});

after(async () => {
  child?.kill('SIGKILL');
  fake?.server.close();
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
});

test('health が「各自のトークンが要る」と伝える', async () => {
  const { setup } = await (await fetch(`${base}/api/health`)).json();
  assert.equal(setup.summary.userTokens, 'required');
});

test('トークン無しでは要約を断る（サーバ所有者に課金を寄せない）', async () => {
  const events = await digest({ url: 'https://youtu.be/iiiiiiiiiii' });
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'error が来ていない');
  assert.equal(err.code, 'USER_TOKEN_REQUIRED');
  assert.match(err.message, /claude setup-token/);
  // 文字起こし自体は返っている（無料なので止める理由がない）
  assert.ok(events.some((e) => e.type === 'transcript'), '文字起こしが返っていない');
});

test('自分のトークンを渡すと、そのアカウントで実行される', async () => {
  const events = await digest({ url: 'https://youtu.be/jjjjjjjjjjj', token: TOKEN });
  const summary = events.filter((e) => e.type === 'summary').map((e) => e.delta).join('');

  // 偽CLIが受け取った CLAUDE_CODE_OAUTH_TOKEN の末尾4文字
  assert.match(summary, /TOKEN_TAIL:9876/, '利用者のトークンが子プロセスへ渡っていない');
  // サーバ側の資格情報は消してから渡すこと（残っていると Claude Code がそちらを優先する）
  assert.match(summary, /LEAKED_KEYS:x/, 'サーバの資格情報が子プロセスに残っている');

  const done = events.at(-1);
  assert.equal(done.billedTo, 'user');
  assert.equal(done.free, true);
  assert.equal(done.cost, 0);
});

test('壊れたトークンは、実行前に弾く', async () => {
  for (const token of ['short', 'has space in it aaaaaaaaaaaaaaaaaaaa']) {
    const events = await digest({ url: 'https://youtu.be/kkkkkkkkkkk', token, fresh: true });
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, `${token} が通ってしまった`);
    assert.equal(err.code, 'USER_TOKEN_MALFORMED');
  }
});

test('トークンを受け取れないエンジンを選んだら、理由を言って断る', async () => {
  const events = await digest({
    url: 'https://youtu.be/lllllllllll', engine: 'ollama', token: TOKEN, fresh: true,
  });
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'error が来ていない');
  // ollama 自体が未起動なので、そちらのエラーでもよい（どちらも「使えない」旨）
  assert.ok(
    ['USER_TOKEN_ENGINE_MISMATCH', 'SUMMARY_ENGINE_UNAVAILABLE'].includes(err.code),
    `想定外のコード: ${err.code}`,
  );
});

/* ── helpers ── */

async function digest(body) {
  const res = await fetch(`${base}/api/digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `digest が ${res.status} を返した`);
  return (await res.text()).split('\n\n')
    .map((b) => b.split('\n').find((l) => l.startsWith('data:')))
    .filter(Boolean)
    .map((l) => JSON.parse(l.slice(5).trim()));
}

const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* まだ */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${url} が起動しませんでした`);
}
