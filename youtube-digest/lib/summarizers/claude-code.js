/**
 * 手元の `claude` コマンド（Claude Code）に要約させる。
 * 既存の Claude Code の契約で動くので、API の従量課金は発生しない。
 *
 * どのアカウントで動くかは3段階で決まる（後のものが勝つ）:
 *   1. サーバの既定        … そのマシンで `claude` にログイン済みのアカウント
 *   2. CLAUDE_CONFIG_DIR   … 別ディレクトリ＝別アカウントのログインを使う
 *   3. 利用者ごとのトークン … リクエストで渡された OAuth トークン。
 *                            その人の契約で消費されるので、共有時はこれを使う。
 *
 * 利用者のトークンは、この子プロセスの環境変数として渡すだけで、
 * 保存もログ出力もしない。
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { has } from '../exec.js';
import { AppError } from '../youtube.js';
import { SYSTEM, buildBody, INSTRUCTION } from './prompt.js';

export const name = 'claude-code';
export const label = 'Claude Code（追加課金なし）';
export const free = true;

const BIN = process.env.CLAUDE_CLI_PATH || 'claude';

export const available = () => has(BIN, '--version');

export async function summarize(input, { onDelta, onStatus, signal, userToken } = {}) {
  onStatus?.(userToken
    ? 'Claude Code が要約しています（あなたの契約で実行中）…'
    : 'Claude Code が要約しています…');

  // プロジェクトの CLAUDE.md などを読み込ませないよう、空のディレクトリで動かす
  const cwd = await mkdtemp(join(tmpdir(), 'ytd-claude-'));
  const args = ['-p', '--output-format', 'text', '--system-prompt', SYSTEM];
  if (process.env.CLAUDE_CLI_MODEL) args.push('--model', process.env.CLAUDE_CLI_MODEL);

  try {
    const text = await spawnCollect(BIN, args, {
      cwd, signal, onDelta,
      env: childEnv(userToken),
      stdin: `${buildBody(input)}\n\n${INSTRUCTION}`,
    });
    if (!text.trim()) throw new AppError('Claude Code から要約が返りませんでした。', 'EMPTY_SUMMARY');
    return {
      text: text.trim(), provider: name, model: 'claude-code',
      usage: null, cost: 0, billedTo: userToken ? 'user' : 'server',
    };
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 子プロセスに渡す環境を組み立てる。
 * 利用者のトークンを使うときは、サーバ側の資格情報を全て取り除いてから渡す。
 * （Claude Code は ANTHROPIC_API_KEY 等を OAuth より優先するため、
 *   消しておかないとサーバのアカウントに課金されてしまう）
 */
function childEnv(userToken) {
  const env = { ...process.env };
  if (!userToken) return env;
  for (const k of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
  ]) delete env[k];
  env.CLAUDE_CODE_OAUTH_TOKEN = userToken;
  return env;
}

function spawnCollect(cmd, args, { cwd, signal, onDelta, stdin, env, timeoutMs = 600_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;

    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); off(); fn(v); } };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new AppError('Claude Code の応答がタイムアウトしました。', 'CLAUDE_CODE_TIMEOUT'));
    }, timeoutMs);
    const abort = () => { child.kill('SIGKILL'); finish(reject, Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    signal?.addEventListener('abort', abort, { once: true });
    const off = () => signal?.removeEventListener('abort', abort);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; onDelta?.(d); });
    child.stderr.on('data', (d) => { err += String(d).slice(0, 4000); });

    child.on('error', (e) => finish(reject, e.code === 'ENOENT'
      ? new AppError('`claude` コマンドが見つかりません。Claude Code を導入するか、別の要約エンジンを選んでください。', 'NO_CLAUDE_CLI')
      : e));

    child.on('close', (code) => {
      if (code === 0) return finish(resolve, out);
      const tail = redact(err.trim().split('\n').at(-1) ?? '');
      if (/credential|authenticat|unauthorized|log ?in|token/i.test(err)) {
        return finish(reject, new AppError(
          'Claude Code の認証に失敗しました。トークンが正しいか、期限切れでないか確認してください。',
          'CLAUDE_CODE_AUTH',
        ));
      }
      finish(reject, new AppError(
        `Claude Code が失敗しました（終了コード ${code}）: ${tail}`.slice(0, 300),
        'CLAUDE_CODE_FAILED',
      ));
    });

    child.stdin.on('error', () => {});   // 早期終了時の EPIPE を握りつぶす
    child.stdin.end(stdin);
  });
}

/** 万一トークンらしき文字列が混ざっても、画面やログには出さない。 */
function redact(text) {
  return String(text).replace(/\b(sk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{40,})\b/g, '[redacted]');
}
