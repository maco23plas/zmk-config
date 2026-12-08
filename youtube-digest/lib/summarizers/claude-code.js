/**
 * 手元の `claude` コマンド（Claude Code）に要約させる。
 * 既存の Claude Code の契約で動くので、API の従量課金は発生しない。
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

export async function summarize(input, { onDelta, onStatus, signal } = {}) {
  onStatus?.('Claude Code が要約しています…');

  // プロジェクトの CLAUDE.md などを読み込ませないよう、空のディレクトリで動かす
  const cwd = await mkdtemp(join(tmpdir(), 'ytd-claude-'));
  const args = ['-p', '--output-format', 'text', '--system-prompt', SYSTEM];
  if (process.env.CLAUDE_CLI_MODEL) args.push('--model', process.env.CLAUDE_CLI_MODEL);

  try {
    const text = await spawnCollect(BIN, args, {
      cwd, signal, onDelta,
      stdin: `${buildBody(input)}\n\n${INSTRUCTION}`,
    });
    if (!text.trim()) throw new AppError('Claude Code から要約が返りませんでした。', 'EMPTY_SUMMARY');
    return { text: text.trim(), provider: name, model: 'claude-code', usage: null, cost: 0 };
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

function spawnCollect(cmd, args, { cwd, signal, onDelta, stdin, timeoutMs = 600_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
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
      finish(reject, new AppError(
        `Claude Code が失敗しました（終了コード ${code}）: ${err.trim().split('\n').at(-1) ?? ''}`.slice(0, 300),
        'CLAUDE_CODE_FAILED',
      ));
    });

    child.stdin.on('error', () => {});   // 早期終了時の EPIPE を握りつぶす
    child.stdin.end(stdin);
  });
}
