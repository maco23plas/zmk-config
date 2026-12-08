/**
 * 要約エンジンの選択。既定は「無料で済む手段を優先」。
 *
 *   claude-code … 手元の `claude` コマンド。既存の Claude Code 契約で動く＝追加課金なし
 *   ollama      … ローカルLLM。完全無料・オフライン
 *   anthropic   … Anthropic API。品質は最上だが従量課金
 *   none        … 要約しない（文字起こしだけ）。当然無料
 */
import * as claudeCode from './summarizers/claude-code.js';
import * as ollama from './summarizers/ollama.js';
import * as anthropic from './summarizers/anthropic.js';
import { AppError, segmentsToPlainText } from './youtube.js';

export const ENGINES = { 'claude-code': claudeCode, ollama, anthropic };

/** 無料の手段から順に試す。 */
const AUTO_ORDER = ['claude-code', 'ollama', 'anthropic'];

const MAX_CHARS = Number(process.env.MAX_TRANSCRIPT_CHARS || 800_000);

/**
 * 利用者が自分の Claude Code トークンを持ち込めるかどうか。
 *   off      … 受け付けない（既定）。要約は常にサーバのアカウントで動く
 *   optional … 渡されればその人の契約で、無ければサーバのアカウントで
 *   required … 必ず各自のトークンで。サーバ所有者に課金が寄らない
 * 人に共有して使わせるなら required にする。
 */
export function userTokenPolicy() {
  const v = (process.env.USER_TOKENS || 'off').trim().toLowerCase();
  return ['off', 'optional', 'required'].includes(v) ? v : 'off';
}

/** トークンを受け取れるエンジンか。 */
const acceptsUserToken = (engine) => engine?.name === 'claude-code';

/**
 * @param {string} [requested] 'auto' | 'none' | エンジン名
 * @returns {Promise<object|null>} null は「要約しない」
 */
export async function resolveEngine(requested) {
  const want = (requested || process.env.SUMMARY_PROVIDER || 'auto').trim().toLowerCase();
  if (want === 'none' || want === 'off') return null;

  if (want !== 'auto') {
    const engine = ENGINES[want];
    if (!engine) {
      throw new AppError(
        `要約エンジン "${want}" は不明です。auto / none / ${Object.keys(ENGINES).join(' / ')} から選んでください。`,
        'BAD_SUMMARY_ENGINE',
      );
    }
    if (!(await engine.available())) {
      throw new AppError(`要約エンジン "${want}" が使える状態ではありません。`, 'SUMMARY_ENGINE_UNAVAILABLE');
    }
    return engine;
  }

  for (const key of AUTO_ORDER) {
    if (await ENGINES[key].available()) return ENGINES[key];
  }
  return null;   // 何も無ければ文字起こしだけ返す
}

export async function summarize(input, { engine, onDelta, onStatus, signal, userToken } = {}) {
  const transcript = segmentsToPlainText(input.segments);
  if (!transcript) throw new AppError('文字起こしが空でした。', 'EMPTY_TRANSCRIPT');
  if (transcript.length > MAX_CHARS) {
    throw new AppError(
      `文字起こしが${Math.round(transcript.length / 10000)}万字あり、一度に要約できる上限を超えています。`
      + '（勝手に切り捨てると要約が歪むため中断しました。MAX_TRANSCRIPT_CHARS で上限を変えられます。）',
      'TRANSCRIPT_TOO_LONG',
    );
  }
  return engine.summarize(input, { onDelta, onStatus, signal, userToken });
}

/**
 * リクエストで渡されたトークンを、方針に照らして採否する。
 * @returns {string|undefined} 実際に使うトークン
 * @throws {AppError} required なのに無い / 受け取れないエンジン
 */
export function vetUserToken(token, engine) {
  const policy = userTokenPolicy();
  const given = typeof token === 'string' ? token.trim() : '';

  if (policy === 'off') return undefined;       // 渡されても黙って捨てる

  if (!acceptsUserToken(engine)) {
    if (policy === 'required') {
      throw new AppError(
        'このサーバは各自の Claude Code トークンでのみ要約します。要約エンジンは claude-code を選んでください。',
        'USER_TOKEN_ENGINE_MISMATCH',
      );
    }
    return undefined;
  }

  if (!given) {
    if (policy === 'required') {
      throw new AppError(
        'このサーバで要約するには、ご自身の Claude Code トークンが必要です。'
        + '手元で `claude setup-token` を実行して発行し、画面の入力欄に貼ってください。',
        'USER_TOKEN_REQUIRED',
      );
    }
    return undefined;
  }

  if (given.length < 20 || /\s/.test(given)) {
    throw new AppError('トークンの形式が正しくないようです。', 'USER_TOKEN_MALFORMED');
  }
  return given;
}

/** 画面や doctor に出す、使える要約エンジンの一覧。 */
export async function describeEngines() {
  const out = [];
  for (const [key, e] of Object.entries(ENGINES)) {
    out.push({ key, label: e.label, free: e.free, available: await e.available() });
  }
  let active = null;
  try { active = (await resolveEngine())?.name ?? 'none'; } catch { active = null; }
  return {
    active,
    requested: process.env.SUMMARY_PROVIDER || 'auto',
    engines: out,
    userTokens: userTokenPolicy(),
  };
}
