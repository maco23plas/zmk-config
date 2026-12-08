/**
 * 文字起こしの取得口。環境に応じてプロバイダを選び、
 * 字幕が無ければ音声からの文字起こしに切り替える。
 *
 *  ローカル実行  : yt-dlp で字幕 → 無ければ 音声DL + Whisper
 *  デプロイ環境  : 外部API（mode=auto なので字幕が無ければAI生成に切替）
 */
import * as ytdlp from './providers/ytdlp.js';
import * as supadata from './providers/supadata.js';
import * as whisper from './providers/whisper.js';
import { AppError } from './youtube.js';

const PROVIDERS = { ytdlp, supadata };

export function preferredLangs() {
  return (process.env.SUBTITLE_LANGS || 'ja,ja-JP,en,en-US')
    .split(',').map((s) => s.trim()).filter(Boolean);
}

/** どのプロバイダを使うか決める。 */
export async function resolveProvider() {
  const want = (process.env.TRANSCRIPT_PROVIDER || 'auto').trim().toLowerCase();

  if (want !== 'auto') {
    const p = PROVIDERS[want];
    if (!p) {
      throw new AppError(
        `TRANSCRIPT_PROVIDER="${want}" は不明です。auto / ytdlp / supadata のいずれかにしてください。`,
        'BAD_PROVIDER',
      );
    }
    if (!(await p.available())) {
      throw new AppError(
        want === 'ytdlp'
          ? 'yt-dlp が見つかりません。`pip install -U yt-dlp` で導入するか、TRANSCRIPT_PROVIDER=supadata にしてください。'
          : 'SUPADATA_API_KEY が未設定です。',
        'PROVIDER_UNAVAILABLE',
      );
    }
    return p;
  }

  if (await ytdlp.available()) return ytdlp;
  if (await supadata.available()) return supadata;

  throw new AppError(
    '字幕を取得する手段がありません。ローカルなら `pip install -U yt-dlp`、'
    + 'デプロイ環境なら SUPADATA_API_KEY を設定してください。',
    'NO_PROVIDER',
    'README の「セットアップ」を参照してください。',
  );
}

/**
 * @param {string} videoId
 * @returns {Promise<{segments:object[], meta:object, source:object}>}
 */
export async function getTranscript(videoId, { onStatus, signal } = {}) {
  const provider = await resolveProvider();
  const langs = preferredLangs();

  const result = await provider.fetchTranscript(videoId, { langs, onStatus, signal });
  if (result.segments?.length) return result;

  // ここから先は「字幕が無かった」場合の手当て。
  if (provider !== ytdlp) {
    throw new AppError(
      'この動画には字幕がなく、自動生成もできませんでした。',
      'NO_CAPTIONS',
    );
  }

  if (!whisper.enabled()) {
    throw new AppError(
      '字幕が見つかりませんでした。音声から文字起こしすることもできますが、OpenAI の従量課金が発生します'
      + '（10分あたり約 $0.06）。使う場合は .env に ENABLE_WHISPER=1 と OPENAI_API_KEY を設定してください。',
      'NO_CAPTIONS',
    );
  }

  onStatus?.('字幕が無いため、音声から文字起こしします…');
  const whisperResult = await ytdlp.withAudio(videoId, { onStatus }, (audio) =>
    whisper.transcribe(audio, { language: langs[0], onStatus, signal }),
  );

  return {
    segments: whisperResult.segments,
    meta: result.meta,
    source: whisperResult.source,
  };
}

/** 画面や doctor コマンドに出す、いま何が使えるかの一覧。 */
export async function describeSetup() {
  const [hasYtdlp, hasSupadata] = await Promise.all([ytdlp.available(), supadata.available()]);
  let active = null;
  try { active = (await resolveProvider()).name; } catch { /* 未設定 */ }
  return {
    requested: process.env.TRANSCRIPT_PROVIDER || 'auto',
    active,
    ytdlp: hasYtdlp,
    supadata: hasSupadata,
    whisperFallback: whisper.enabled() && hasYtdlp,
    anthropicKey: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
    langs: preferredLangs(),
  };
}
