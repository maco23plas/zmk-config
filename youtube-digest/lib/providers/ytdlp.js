/**
 * ローカル実行向けプロバイダ。yt-dlp に字幕と音声を取ってこさせる。
 * 自宅や社内のIPから叩く分には無料・無制限で、YouTube 側の仕様変更にも
 * `yt-dlp -U` で追従できる。
 */
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, has } from '../exec.js';
import { parseSubtitle } from '../subtitles.js';
import { AppError, watchUrl, estimateDuration } from '../youtube.js';

export const name = 'ytdlp';

const BIN = process.env.YTDLP_PATH || 'yt-dlp';
const SUB_EXT = /\.([A-Za-z0-9_-]+)\.(json3|srv3|srv2|srv1|vtt|srt|ttml)$/;

export const available = () => has(BIN);

/** 環境変数で足せる共通オプション（Bot判定回避用の cookie など）。 */
function commonArgs() {
  const a = ['--no-playlist', '--no-warnings', '--no-progress', '--retries', '3'];
  if (process.env.YTDLP_COOKIES_FROM_BROWSER) {
    a.push('--cookies-from-browser', process.env.YTDLP_COOKIES_FROM_BROWSER);
  }
  if (process.env.YTDLP_COOKIES_FILE) {
    a.push('--cookies', process.env.YTDLP_COOKIES_FILE);
  }
  if (process.env.YTDLP_EXTRA_ARGS) {
    a.push(...process.env.YTDLP_EXTRA_ARGS.split(/\s+/).filter(Boolean));
  }
  return a;
}

/** yt-dlp の情報JSONを、画面に出す形に揃える。 */
function toMeta(info, videoId) {
  if (!info) return { videoId, url: watchUrl(videoId) };
  return {
    videoId,
    url: info.webpage_url || watchUrl(videoId),
    title: info.title || undefined,
    channel: info.uploader || info.channel || undefined,
    channelUrl: info.uploader_url || info.channel_url || undefined,
    duration: Number(info.duration) || undefined,
    uploadDate: info.upload_date || undefined,
    viewCount: Number(info.view_count) || undefined,
    thumbnail: info.thumbnail || undefined,
    description: info.description ? String(info.description).slice(0, 4000) : undefined,
  };
}

/** `ja,en` → `ja.*,en.*,-live_chat` （ja-JP や ja-orig も拾う） */
const langSpec = (langs) =>
  [...new Set(langs.map((l) => `${l.split('-')[0]}.*`))].join(',') + ',-live_chat';

/**
 * 字幕を取得する。手動字幕 → 自動字幕 → なし の順に試す。
 * @returns {Promise<{segments:object[]|null, meta:object, source:object|null}>}
 */
export async function fetchTranscript(videoId, { langs = ['ja', 'en'], onStatus } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ytd-sub-'));
  try {
    onStatus?.('yt-dlp で字幕を探しています…');
    let out;
    try {
      out = await run(BIN, [
        ...commonArgs(),
        '--skip-download',
        '--write-subs', '--write-auto-subs',
        '--sub-langs', langSpec(langs),
        '--sub-format', 'json3/srv3/srv1/vtt/best',
        '--print-json',
        '--paths', dir, '-o', 'sub.%(ext)s',
        watchUrl(videoId),
      ], { timeoutMs: 180_000 });
    } catch (err) {
      throw translate(err);
    }

    const info = parseFirstJson(out.stdout);
    const meta = toMeta(info, videoId);
    const manual = new Set(Object.keys(info?.subtitles ?? {}));

    const files = (await readdir(dir)).filter((f) => SUB_EXT.test(f));
    if (files.length === 0) return { segments: null, meta, source: null };

    const picked = pickFile(files, langs, manual);
    const raw = await readFile(join(dir, picked.file), 'utf8');
    const segments = parseSubtitle(raw, picked.ext);
    if (segments.length === 0) return { segments: null, meta, source: null };

    if (!meta.duration) meta.duration = estimateDuration(segments);
    return {
      segments,
      meta,
      source: {
        kind: 'subtitles',
        lang: picked.lang,
        auto: !manual.has(picked.lang),
        provider: name,
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 希望言語の順、手動字幕優先、json3 優先でファイルを一つ選ぶ。 */
export function pickFile(files, langs, manual) {
  const parsed = files.map((file) => {
    const m = file.match(SUB_EXT);
    return { file, lang: m[1], ext: m[2] };
  });
  const extRank = ['json3', 'srv3', 'srv2', 'srv1', 'vtt', 'srt', 'ttml'];
  const langRank = (lang) => {
    const i = langs.findIndex((l) => lang === l || lang.startsWith(`${l.split('-')[0]}-`) || lang.split('-')[0] === l.split('-')[0]);
    return i === -1 ? langs.length : i;
  };
  return parsed.sort((a, b) =>
    langRank(a.lang) - langRank(b.lang) ||
    (manual.has(b.lang) ? 1 : 0) - (manual.has(a.lang) ? 1 : 0) ||
    extRank.indexOf(a.ext) - extRank.indexOf(b.ext),
  )[0];
}

/**
 * 音声を mp3(32kbps/モノラル) で落として fn に渡し、終わったら必ず消す。
 * 1時間で約15MBなので Whisper の25MB制限にも収まりやすい。
 */
export async function withAudio(videoId, { onStatus } = {}, fn) {
  if (!(await has('ffmpeg'))) {
    throw new AppError(
      '音声の文字起こしには ffmpeg が必要です。`brew install ffmpeg`（macOS）などで入れてください。',
      'NO_FFMPEG',
    );
  }
  const dir = await mkdtemp(join(tmpdir(), 'ytd-aud-'));
  try {
    onStatus?.('音声をダウンロードしています…');
    try {
      await run(BIN, [
        ...commonArgs(),
        '-f', 'bestaudio/best',
        '-x', '--audio-format', 'mp3',
        '--postprocessor-args', 'ExtractAudio:-ac 1 -b:a 32k',
        '--paths', dir, '-o', 'audio.%(ext)s',
        watchUrl(videoId),
      ], { timeoutMs: 900_000 });
    } catch (err) {
      throw translate(err);
    }
    const file = (await readdir(dir)).find((f) => f.startsWith('audio.'));
    if (!file) throw new AppError('音声ファイルを取得できませんでした。', 'NO_AUDIO');
    const path = join(dir, file);
    const { size } = await stat(path);
    return await fn({ path, size, dir });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function parseFirstJson(stdout) {
  for (const line of String(stdout).split('\n')) {
    const t = line.trim();
    if (t.startsWith('{')) {
      try { return JSON.parse(t); } catch { /* 次の行を試す */ }
    }
  }
  return null;
}

/** yt-dlp の stderr を、読んで対処できる日本語にする。 */
function translate(err) {
  const s = String(err?.stderr || err?.message || '');
  if (err instanceof AppError && err.code === 'CMD_NOT_FOUND') {
    return new AppError(
      'yt-dlp が見つかりません。`pip install -U yt-dlp` または `brew install yt-dlp` で導入してください。',
      'NO_YTDLP',
    );
  }
  if (/Sign in to confirm|not a bot|consent/i.test(s)) {
    return new AppError(
      'YouTube にボット判定されました。ブラウザのCookieを使うと通ります（.env に YTDLP_COOKIES_FROM_BROWSER=chrome など）。',
      'YT_BOT_WALL',
    );
  }
  if (/Private video/i.test(s)) return new AppError('非公開動画のため取得できません。', 'YT_PRIVATE');
  if (/members-only|This video is available to/i.test(s)) {
    return new AppError('メンバー限定動画のため取得できません。', 'YT_MEMBERS_ONLY');
  }
  if (/Video unavailable|has been removed|does not exist/i.test(s)) {
    return new AppError('動画が存在しないか、削除・非公開になっています。', 'YT_UNAVAILABLE');
  }
  if (/age|confirm your age/i.test(s)) {
    return new AppError('年齢制限付き動画です。Cookie の設定が必要です。', 'YT_AGE_GATE');
  }
  if (/HTTP Error 429|Too Many Requests/i.test(s)) {
    return new AppError('YouTube から一時的に拒否されました（429）。しばらく待って再試行してください。', 'YT_RATE_LIMIT');
  }
  if (/is not a valid URL|Unsupported URL/i.test(s)) {
    return new AppError('YouTube の動画URLとして扱えませんでした。', 'NOT_YOUTUBE');
  }
  const e = new AppError(`yt-dlp が失敗しました: ${s.split('\n').filter(Boolean).at(-1) ?? ''}`.slice(0, 400), 'YTDLP_FAILED');
  return e;
}
