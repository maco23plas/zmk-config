/** YouTube の URL 解釈と、字幕データの共通整形。外部通信はしない。 */

const ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * 投げられた文字列から動画IDを取り出す。
 * watch / youtu.be / shorts / live / embed / 生ID に対応。
 * @returns {string} 11文字の動画ID
 * @throws {AppError} 解釈できないとき
 */
export function parseVideoId(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new AppError('URLが空です。', 'EMPTY_URL');
  if (ID.test(raw)) return raw;

  let u;
  try {
    u = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    throw new AppError('URLとして読めませんでした。', 'BAD_URL');
  }

  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  const seg = u.pathname.split('/').filter(Boolean);

  let id = null;
  if (host === 'youtu.be') id = seg[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (seg[0] === 'watch') id = u.searchParams.get('v');
    else if (['shorts', 'live', 'embed', 'v'].includes(seg[0])) id = seg[1];
    else if (u.searchParams.get('v')) id = u.searchParams.get('v');
  }

  if (!id || !ID.test(id)) {
    throw new AppError(
      'YouTubeの動画URLを見つけられませんでした。watch / youtu.be / shorts / live の形式に対応しています。',
      'NOT_YOUTUBE',
    );
  }
  return id;
}

/** URL の t / start パラメータを秒で返す（無ければ 0）。 */
export function parseStartSeconds(input) {
  try {
    const u = new URL(String(input).includes('://') ? input : `https://${input}`);
    const t = u.searchParams.get('t') ?? u.searchParams.get('start') ?? u.hash.match(/t=([\dhms]+)/)?.[1];
    if (!t) return 0;
    if (/^\d+$/.test(t)) return Number(t);
    const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
    return (Number(m?.[1] ?? 0) * 3600) + (Number(m?.[2] ?? 0) * 60) + Number(m?.[3] ?? 0);
  } catch {
    return 0;
  }
}

export const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

/** 秒 → "1:02:03" / "2:05" */
export function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

/**
 * 字幕セグメントを整える。重ね表示される自動字幕の重複行を畳み、
 * 空白を正規化し、時刻順に並べる。
 * @param {{start:number,dur?:number,text:string}[]} segments
 */
export function normalizeSegments(segments) {
  const clean = [];
  for (const s of segments ?? []) {
    const text = String(s.text ?? '')
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const start = Math.max(0, Number(s.start) || 0);
    const dur = Number(s.dur) > 0 ? Number(s.dur) : undefined;
    // 自動字幕は直前の行を丸ごと含んだ行を連続で吐く。末尾一致なら差分だけ残す。
    const prev = clean.at(-1);
    if (prev) {
      if (text === prev.text) continue;
      if (text.startsWith(prev.text) && text.length > prev.text.length) {
        prev.text = text;
        if (dur !== undefined) prev.dur = dur;
        continue;
      }
      if (prev.text.endsWith(text)) continue;
    }
    clean.push({ start, dur, text });
  }
  return clean.sort((a, b) => a.start - b.start);
}

/** セグメントを、要約に渡す [mm:ss] 付きのプレーンテキストにする。 */
export function segmentsToPlainText(segments, { stampEvery = 30 } = {}) {
  const out = [];
  let nextStamp = 0;
  for (const s of segments) {
    if (s.start >= nextStamp) {
      out.push(`\n[${formatTime(s.start)}] `);
      nextStamp = s.start + stampEvery;
    }
    out.push(s.text, ' ');
  }
  return out.join('').replace(/\n{2,}/g, '\n').trim();
}

/** 合計再生時間の推定（秒）。 */
export function estimateDuration(segments) {
  const last = segments.at(-1);
  return last ? Math.round(last.start + (last.dur ?? 0)) : 0;
}

/** 利用者にそのまま見せてよいメッセージを持つエラー。 */
export class AppError extends Error {
  constructor(message, code = 'ERROR', hint) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.hint = hint;
  }
}
