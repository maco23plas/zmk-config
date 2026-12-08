/**
 * デプロイ環境向けプロバイダ。データセンターIPからでも通る外部APIを使う。
 * API 仕様: https://docs.supadata.ai/youtube/get-transcript
 *   GET https://api.supadata.ai/v1/transcript?url=&lang=&text=false&mode=auto
 *   header: x-api-key
 *   200 → { content:[{text, offset(ms), duration(ms), lang}], lang, availableLangs }
 *   202 → { jobId } を GET /v1/transcript/{jobId} でポーリング
 *   206 → 字幕なし
 * mode=auto は既存字幕が無ければAI生成に切り替わるので、
 * ローカルの Whisper フォールバックに相当する役目も果たす。
 */
import { normalizeSegments, AppError, watchUrl, estimateDuration } from '../youtube.js';

export const name = 'supadata';

const BASE = (process.env.SUPADATA_BASE_URL || 'https://api.supadata.ai/v1').replace(/\/$/, '');
const key = () => process.env.SUPADATA_API_KEY?.trim();

export const available = async () => Boolean(key());

export async function fetchTranscript(videoId, { langs = ['ja'], onStatus, signal } = {}) {
  const apiKey = key();
  if (!apiKey) {
    throw new AppError(
      'SUPADATA_API_KEY が未設定です。https://supadata.ai でキーを取得して .env に入れてください。',
      'NO_SUPADATA_KEY',
    );
  }

  const url = new URL(`${BASE}/transcript`);
  url.searchParams.set('url', watchUrl(videoId));
  url.searchParams.set('text', 'false');
  url.searchParams.set('mode', process.env.SUPADATA_MODE || 'auto');
  if (langs[0]) url.searchParams.set('lang', langs[0].split('-')[0]);

  onStatus?.('字幕取得APIに問い合わせています…');
  let body = await request(url, apiKey, signal);

  // 長い動画は 202 でジョブが返るので完了まで待つ。
  if (body?.jobId && !body.content) {
    onStatus?.('サーバー側で処理中です。完了を待っています…');
    body = await pollJob(body.jobId, apiKey, { onStatus, signal });
  }

  const segments = toSegments(body);
  const meta = { videoId, url: watchUrl(videoId) };
  if (!segments || segments.length === 0) {
    return { segments: null, meta, source: null, availableLangs: body?.availableLangs };
  }
  meta.duration = estimateDuration(segments);
  return {
    segments,
    meta,
    source: {
      kind: 'subtitles',
      lang: body.lang || langs[0],
      auto: true,
      provider: name,
      availableLangs: body.availableLangs,
    },
  };
}

async function request(url, apiKey, signal) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'x-api-key': apiKey, accept: 'application/json' },
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new AppError(`字幕取得APIに接続できませんでした: ${err.message}`, 'SUPADATA_UNREACHABLE');
  }

  if (res.status === 206) {
    throw new AppError(
      'この動画には字幕がなく、自動生成もできませんでした。',
      'NO_CAPTIONS',
    );
  }
  if (!res.ok) throw httpError(res.status, await safeText(res));
  return res.json();
}

async function pollJob(jobId, apiKey, { onStatus, signal, timeoutMs = 600_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let waited = 0;
  while (Date.now() < deadline) {
    await sleep(1000, signal);
    waited += 1;
    const res = await fetch(`${BASE}/transcript/${encodeURIComponent(jobId)}`, {
      headers: { 'x-api-key': apiKey, accept: 'application/json' },
      signal,
    });
    if (!res.ok) throw httpError(res.status, await safeText(res));
    const body = await res.json();
    if (body.status === 'completed') return body;
    if (body.status === 'failed') {
      throw new AppError(`字幕の生成に失敗しました: ${body.error ?? '理由不明'}`, 'SUPADATA_JOB_FAILED');
    }
    if (waited % 10 === 0) onStatus?.(`サーバー側で処理中です…（${waited}秒経過）`);
  }
  throw new AppError('字幕APIの処理が時間内に終わりませんでした。', 'SUPADATA_TIMEOUT');
}

/** content は配列（セグメント）か文字列（text=true）のどちらか。 */
function toSegments(body) {
  const c = body?.content;
  if (!c) return null;
  if (typeof c === 'string') {
    return c.trim() ? normalizeSegments([{ start: 0, text: c }]) : null;
  }
  if (!Array.isArray(c)) return null;
  return normalizeSegments(
    c.map((s) => ({
      start: Number(s.offset ?? 0) / 1000,
      dur: Number(s.duration) > 0 ? Number(s.duration) / 1000 : undefined,
      text: s.text ?? '',
    })),
  );
}

function httpError(status, text) {
  const detail = text ? ` (${text.slice(0, 200)})` : '';
  if (status === 401 || status === 403) {
    return new AppError(`字幕取得APIの認証に失敗したか、動画が制限されています${detail}`, 'SUPADATA_AUTH');
  }
  if (status === 404) return new AppError('動画が存在しないか非公開です。', 'YT_UNAVAILABLE');
  if (status === 429) return new AppError('字幕取得APIのレート上限に達しました。少し待って再試行してください。', 'SUPADATA_RATE_LIMIT');
  if (status >= 500) return new AppError(`字幕取得APIがエラーを返しました（${status}）。再試行してください。`, 'SUPADATA_SERVER');
  return new AppError(`字幕取得APIがエラーを返しました（${status}）${detail}`, 'SUPADATA_ERROR');
}

const safeText = (res) => res.text().catch(() => '');

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });
