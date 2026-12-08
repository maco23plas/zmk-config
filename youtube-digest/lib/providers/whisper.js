/**
 * 字幕が無い動画向け。音声を OpenAI の文字起こしAPIに投げる。
 * 25MBの上限があるので、超える場合は ffmpeg で分割して順に送り、
 * 各パートの実測尺を足し込んでタイムスタンプを連続させる。
 *
 * タイムスタンプ付きで返るのは whisper-1 のみ（verbose_json 対応）。
 * gpt-4o-transcribe 系は本文だけが返るので、その場合は1区間として扱う。
 */
import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { run, has } from '../exec.js';
import { normalizeSegments, AppError } from '../youtube.js';

export const name = 'whisper';

const ENDPOINT = process.env.OPENAI_BASE_URL
  ? `${process.env.OPENAI_BASE_URL.replace(/\/$/, '')}/audio/transcriptions`
  : 'https://api.openai.com/v1/audio/transcriptions';
const MODEL = () => process.env.WHISPER_MODEL || 'whisper-1';
const LIMIT = 24 * 1024 * 1024;   // 25MB上限に対する安全マージン
const CHUNK_SECONDS = 900;        // 15分

// 課金が発生するので、明示的に 1 にしたときだけ有効にする
export const enabled = () =>
  process.env.ENABLE_WHISPER === '1' && Boolean(process.env.OPENAI_API_KEY?.trim());

/**
 * @param {{path:string, size:number, dir:string}} audio
 * @returns {Promise<{segments:object[], source:object}>}
 */
export async function transcribe(audio, { language, onStatus, signal } = {}) {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      '音声の文字起こしには OPENAI_API_KEY が必要です。.env に設定してください。',
      'NO_OPENAI_KEY',
    );
  }

  const parts = audio.size > LIMIT
    ? await split(audio, { onStatus })
    : [{ path: audio.path, offset: 0 }];

  const all = [];
  for (const [i, part] of parts.entries()) {
    onStatus?.(
      parts.length > 1
        ? `音声を文字起こししています… (${i + 1}/${parts.length})`
        : '音声を文字起こししています…',
    );
    const segs = await transcribeOne(part.path, apiKey, { language, signal });
    for (const s of segs) all.push({ ...s, start: s.start + part.offset });
  }

  if (parts.length > 1) {
    await rm(parts[0].tmpDir ?? '', { recursive: true, force: true }).catch(() => {});
  }

  const segments = normalizeSegments(all);
  if (segments.length === 0) {
    throw new AppError('音声から文字を取り出せませんでした（無音の可能性があります）。', 'EMPTY_TRANSCRIPT');
  }
  return {
    segments,
    source: { kind: 'whisper', provider: name, model: MODEL(), auto: true, chunks: parts.length },
  };
}

async function transcribeOne(path, apiKey, { language, signal }) {
  const model = MODEL();
  const wantsTimestamps = model === 'whisper-1';
  const form = new FormData();
  form.set('file', new Blob([await readFile(path)]), `audio${extname(path) || '.mp3'}`);
  form.set('model', model);
  form.set('response_format', wantsTimestamps ? 'verbose_json' : 'json');
  if (wantsTimestamps) form.set('timestamp_granularities[]', 'segment');
  if (language) form.set('language', String(language).split('-')[0]);

  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new AppError(`文字起こしAPIに接続できませんでした: ${err.message}`, 'WHISPER_UNREACHABLE');
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const msg = (() => { try { return JSON.parse(text)?.error?.message; } catch { return null; } })();
    if (res.status === 401) throw new AppError('OPENAI_API_KEY が拒否されました。', 'WHISPER_AUTH');
    if (res.status === 429) throw new AppError('文字起こしAPIのレート上限に達しました。', 'WHISPER_RATE_LIMIT');
    if (res.status === 413) throw new AppError('音声ファイルが大きすぎます。', 'WHISPER_TOO_LARGE');
    throw new AppError(
      `文字起こしAPIがエラーを返しました（${res.status}）: ${(msg ?? text).slice(0, 200)}`,
      'WHISPER_ERROR',
    );
  }

  const body = await res.json();
  if (Array.isArray(body.segments) && body.segments.length) {
    return body.segments.map((s) => ({
      start: Number(s.start) || 0,
      dur: Number(s.end) > Number(s.start) ? Number(s.end) - Number(s.start) : undefined,
      text: s.text ?? '',
    }));
  }
  // タイムスタンプ非対応モデル: 全文を1区間として返す
  return body.text ? [{ start: 0, text: body.text }] : [];
}

/** ffmpeg で分割し、各パートの実測尺から開始位置を積み上げる。 */
async function split(audio, { onStatus } = {}) {
  if (!(await has('ffmpeg'))) {
    throw new AppError(
      `音声が${Math.round(audio.size / 1024 / 1024)}MBあり分割が必要ですが、ffmpeg がありません。`,
      'NO_FFMPEG',
    );
  }
  onStatus?.('長い音声を分割しています…');
  const dir = await mkdtemp(join(tmpdir(), 'ytd-split-'));
  const ext = extname(audio.path) || '.mp3';
  await run('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-i', audio.path,
    '-f', 'segment', '-segment_time', String(CHUNK_SECONDS),
    '-c', 'copy',
    join(dir, `part%03d${ext}`),
  ], { timeoutMs: 600_000 });

  const files = (await readdir(dir)).filter((f) => f.startsWith('part')).sort();
  if (files.length === 0) throw new AppError('音声の分割に失敗しました。', 'SPLIT_FAILED');

  const parts = [];
  let offset = 0;
  for (const f of files) {
    const path = join(dir, f);
    parts.push({ path, offset, tmpDir: dir });
    offset += await probeDuration(path).catch(() => CHUNK_SECONDS);
  }
  return parts;
}

async function probeDuration(path) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path,
  ], { timeoutMs: 30_000 });
  const d = Number(String(stdout).trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error('bad duration');
  return d;
}
