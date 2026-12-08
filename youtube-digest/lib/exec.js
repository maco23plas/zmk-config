import { spawn } from 'node:child_process';
import { AppError } from './youtube.js';

/**
 * 外部コマンドを引数配列で実行する。シェルを経由しないので、
 * URL などの入力がシェルに解釈されることはない。
 * @returns {Promise<{stdout:string, stderr:string}>}
 */
export function run(cmd, args, { timeoutMs = 600_000, cwd, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let size = 0;
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      size += d.length;
      if (size <= maxBuffer) stdout += d;
    });
    child.stderr.on('data', (d) => { stderr += d.slice(0, 8192); });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new AppError(`コマンド "${cmd}" が見つかりません。`, 'CMD_NOT_FOUND'));
      } else {
        reject(err);
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return reject(new AppError(`${cmd} がタイムアウトしました。`, 'CMD_TIMEOUT'));
      if (code !== 0) {
        const err = new Error(`${cmd} exited with ${code}: ${stderr.trim().slice(0, 1500)}`);
        err.code = 'CMD_FAILED';
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

/** コマンドが実行可能かを一度だけ調べて覚える。 */
const probed = new Map();
export async function has(cmd, versionArg = '--version') {
  if (probed.has(cmd)) return probed.get(cmd);
  const p = run(cmd, [versionArg], { timeoutMs: 15_000 })
    .then(() => true)
    .catch(() => false);
  probed.set(cmd, p);
  return p;
}
