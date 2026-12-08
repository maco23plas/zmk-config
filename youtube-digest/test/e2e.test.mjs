/**
 * サーバ全体の通し試験。
 * 偽の上流APIを立て、本物の server.js を子プロセスで起動して HTTP で叩く。
 * つまり providers / transcript / summarize / handler は全て本物を通る。
 *
 *   npm test
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstreams } from './fake-upstreams.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

let fake, child, base, cacheDir;

before(async () => {
  fake = await startFakeUpstreams();
  cacheDir = await mkdtemp(join(tmpdir(), 'ytd-test-cache-'));

  const port = 3400 + (process.pid % 200);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      TRANSCRIPT_PROVIDER: 'supadata',
      SUPADATA_API_KEY: 'test-key',
      SUPADATA_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.port}`,
      CACHE_DIR: cacheDir,
      SUBTITLE_LANGS: 'ja,en',
      SUMMARY_PROVIDER: 'anthropic',
      CLAUDE_CLI_PATH: join(ROOT, 'test/fake-claude-cli.sh'),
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

test('GET /api/health が、使えるプロバイダを報告する', async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  const { ok, setup } = await res.json();
  assert.equal(ok, true);
  assert.equal(setup.active, 'supadata');
  assert.equal(setup.anthropicKey, true);
  assert.deepEqual(setup.langs, ['ja', 'en']);
});

test('静的ファイルが配られ、public の外には出られない', async () => {
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /YouTube Digest/);

  const css = await fetch(`${base}/style.css`);
  assert.match(css.headers.get('content-type'), /text\/css/);

  // パストラバーサルで package.json を抜けない（index.html にフォールバックする）
  const escape = await fetch(`${base}/../package.json`);
  const body = await escape.text();
  assert.ok(!body.includes('"@anthropic-ai/sdk"'), 'public の外のファイルが露出している');
});

test('POST /api/digest が 文字起こし → 要約 を順に流す', async () => {
  const events = await digest({ url: VIDEO });

  const types = events.map((e) => e.type);
  assert.ok(types.includes('meta'), 'meta が来ていない');
  assert.ok(types.includes('transcript'), 'transcript が来ていない');
  assert.ok(types.includes('done'), 'done が来ていない');
  assert.ok(!types.includes('error'), `error が出た: ${JSON.stringify(events.find((e) => e.type === 'error'))}`);

  // 順序: meta → transcript → summary → done
  assert.ok(types.indexOf('meta') < types.indexOf('transcript'));
  assert.ok(types.indexOf('transcript') < types.indexOf('summary'));
  assert.equal(types.at(-1), 'done');

  const meta = events.find((e) => e.type === 'meta');
  assert.equal(meta.meta.videoId, 'dQw4w9WgXcQ');
  assert.equal(meta.source.provider, 'supadata');
  assert.equal(meta.source.lang, 'ja');

  // 偽APIの ms 単位 offset が秒に直り、本数が合っていること
  const tr = events.find((e) => e.type === 'transcript');
  assert.equal(tr.segments.length, fake.segments.length);
  assert.equal(tr.segments[0].start, 0);
  assert.equal(tr.segments[1].start, 13);
  assert.equal(tr.segments[1].dur, 12);
  assert.equal(tr.segments[0].text, fake.segments[0].text);

  // 要約はデルタを連結すると元の文章に一致する
  const summary = events.filter((e) => e.type === 'summary').map((e) => e.delta).join('');
  assert.ok(events.filter((e) => e.type === 'summary').length > 5, 'ストリームが分割されていない');
  assert.equal(summary.trim(), fake.summary.trim());
  assert.match(summary, /## 章立て/);
  assert.match(summary, /\[\d+:\d{2}\]/);

  const done = events.at(-1);
  assert.equal(done.model, 'claude-opus-5-5');
  assert.equal(done.usage.input, 4321);
  assert.equal(done.usage.output, 980);
  assert.equal(done.usage.cacheWrite, 3900);
  assert.ok(done.usage.estimatedUsd > 0, '概算コストが出ていない');
  assert.equal(done.cost, done.usage.estimatedUsd);
  assert.equal(done.free, false, 'anthropic は有料と報告されるべき');
  assert.equal(done.summarized, true);
  assert.equal(done.engine, 'anthropic');
  assert.equal(done.truncated, false);
});

test('2回目は キャッシュから即返り、fresh:true では作り直す', async () => {
  const second = await digest({ url: VIDEO });
  const done = second.at(-1);
  assert.equal(done.cached, true);
  assert.equal(second.find((e) => e.type === 'meta').cached, true);
  // キャッシュでも要約と文字起こしは揃って返る
  assert.equal(
    second.filter((e) => e.type === 'summary').map((e) => e.delta).join('').trim(),
    fake.summary.trim(),
  );
  assert.equal(second.find((e) => e.type === 'transcript').segments.length, fake.segments.length);

  const third = await digest({ url: VIDEO, fresh: true });
  assert.notEqual(third.at(-1).cached, true);
});

test('URL の各形式を受け、おかしなものは 400 で断る', async () => {
  for (const url of ['https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ']) {
    const events = await digest({ url });
    assert.equal(events.find((e) => e.type === 'meta')?.meta.videoId, 'dQw4w9WgXcQ', `${url} が通らない`);
  }
  for (const url of ['https://example.com/x', 'not a url', '']) {
    const res = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    assert.equal(res.status, 400, `${JSON.stringify(url)} が通ってしまった`);
    const body = await res.json();
    assert.ok(body.code, 'エラーコードが無い');
  }
});

test('字幕が無い動画は、理由の分かるエラーになる', async () => {
  fake.setScenario('no-captions');
  try {
    const events = await digest({ url: 'https://youtu.be/aaaaaaaaaaa', fresh: true });
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, 'error イベントが来ていない');
    assert.equal(err.code, 'NO_CAPTIONS');
    assert.match(err.message, /字幕/);
  } finally {
    fake.setScenario('ok');
  }
});

test('Claude 側の障害が、そのまま500にならずエラーイベントで返る', async () => {
  fake.setScenario('claude-500');
  try {
    const events = await digest({ url: 'https://youtu.be/bbbbbbbbbbb', fresh: true });
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, 'error イベントが来ていない');
    assert.equal(err.code, 'CLAUDE_ERROR');
    // 文字起こしは成功しているので、そこまでは届いている
    assert.ok(events.some((e) => e.type === 'transcript'), '文字起こしが届いていない');
  } finally {
    fake.setScenario('ok');
  }
});

test('GET /api/history に処理済みの動画が載る', async () => {
  const { items } = await (await fetch(`${base}/api/history`)).json();
  assert.ok(Array.isArray(items));
  assert.ok(items.some((i) => i.videoId === 'dQw4w9WgXcQ'), '履歴に載っていない');
});

test('summarize:false なら要約せず、費用ゼロで文字起こしだけ返す', async () => {
  const events = await digest({ url: 'https://youtu.be/ccccccccccc', summarize: false });
  assert.ok(events.some((e) => e.type === 'transcript'), '文字起こしが無い');
  assert.equal(events.filter((e) => e.type === 'summary').length, 0, '要約が走ってしまった');
  const done = events.at(-1);
  assert.equal(done.summarized, false);
  assert.equal(done.cost, 0);
  assert.equal(done.free, true);
  assert.equal(done.usage, null);
});

test('engine:"claude-code" が課金なしで要約を返す', async () => {
  const events = await digest({ url: 'https://youtu.be/ddddddddddd', engine: 'claude-code' });
  const summary = events.filter((e) => e.type === 'summary').map((e) => e.delta).join('');
  assert.match(summary, /偽CLIが返した要約です/);
  assert.match(summary, /## 章立て/);
  const done = events.at(-1);
  assert.equal(done.summarized, true);
  assert.equal(done.engine, 'claude-code');
  assert.equal(done.free, true);
  assert.equal(done.cost, 0);
  assert.equal(done.usage, null, '無料エンジンでトークン課金を報告してはいけない');
});

test('要約なしで取った後、同じ動画の要約だけ後から足せる', async () => {
  const id = 'https://youtu.be/eeeeeeeeeee';
  await digest({ url: id, summarize: false, fresh: true });

  const after = await digest({ url: id, engine: 'claude-code' });
  // 文字起こしはキャッシュから出るので取り直さない
  assert.ok(after.some((e) => e.type === 'meta' && e.cached === true), 'キャッシュが使われていない');
  assert.match(
    after.filter((e) => e.type === 'summary').map((e) => e.delta).join(''),
    /偽CLIが返した要約です/,
  );
  assert.equal(after.at(-1).summarized, true);
});

test('既定(USER_TOKENS=off)では、渡されたトークンを使わない', async () => {
  const events = await digest({
    url: 'https://youtu.be/ggggggggggg', engine: 'claude-code',
    token: 'user-token-aaaaaaaaaaaaaaaaaaaa-1234', fresh: true,
  });
  const summary = events.filter((e) => e.type === 'summary').map((e) => e.delta).join('');
  assert.match(summary, /TOKEN_TAIL:none/, 'off なのにトークンが子プロセスへ渡っている');
  assert.equal(events.at(-1).billedTo, 'server');
});

test('トークンは応答にもキャッシュにも残らない', async () => {
  const token = 'user-token-bbbbbbbbbbbbbbbbbbbb-5678';
  const events = await digest({
    url: 'https://youtu.be/hhhhhhhhhhh', engine: 'claude-code', token, fresh: true,
  });
  const raw = JSON.stringify(events);
  assert.ok(!raw.includes(token), '応答にトークンが混ざっている');

  const files = await readdir(cacheDir);
  for (const f of files) {
    const body = await readFile(join(cacheDir, f), 'utf8');
    assert.ok(!body.includes(token), `キャッシュ ${f} にトークンが書かれている`);
  }
});

test('存在しない要約エンジンを指定したら断る', async () => {
  const events = await digest({ url: 'https://youtu.be/fffffffffff', engine: 'gpt', fresh: true });
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'error が来ていない');
  assert.equal(err.code, 'BAD_SUMMARY_ENGINE');
});

test('GET /api/health が各要約エンジンの可否と有料かを返す', async () => {
  const { setup } = await (await fetch(`${base}/api/health`)).json();
  const byKey = Object.fromEntries(setup.summary.engines.map((e) => [e.key, e]));
  assert.equal(byKey['claude-code'].free, true);
  assert.equal(byKey.ollama.free, true);
  assert.equal(byKey.anthropic.free, false);
  assert.equal(byKey['claude-code'].available, true, '偽CLIが使える状態のはず');
  assert.equal(setup.summary.active, 'anthropic');
});

/* ── helpers ── */

async function digest(body) {
  const res = await fetch(`${base}/api/digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `digest が ${res.status} を返した`);
  const text = await res.text();
  return text.split('\n\n')
    .map((b) => b.split('\n').find((l) => l.startsWith('data:')))
    .filter(Boolean)
    .map((l) => JSON.parse(l.slice(5).trim()));
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* まだ起動していない */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${url} が起動しませんでした`);
}
