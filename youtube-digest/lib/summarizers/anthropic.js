/**
 * Anthropic API で要約する。**従量課金が発生する唯一のエンジン。**
 * 品質は一番高いが、無料で済ませたい場合は claude-code / ollama を選ぶこと。
 */
import Anthropic from '@anthropic-ai/sdk';
import { AppError } from '../youtube.js';
import { SYSTEM, buildBody, INSTRUCTION } from './prompt.js';

export const name = 'anthropic';
export const label = 'Anthropic API（従量課金）';
export const free = false;

/** 100万トークンあたりの単価（USD）。概算表示に使う。 */
export const PRICES = {
  'claude-opus-5-5':   { input: 4,    output: 20,  cacheWrite: 5,     cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2,    output: 10,  cacheWrite: 2.5,   cacheRead: 0.1 },
  'claude-haiku-5-5':  { input: 0.10, output: 0.5, cacheWrite: 0.125, cacheRead: 0.005 },
};
/** 安全性フィルタでの拒否時にサーバ側で別モデルへ回せるもの。 */
const SUPPORTS_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

export const DEFAULT_MODEL = 'claude-opus-5-5';
const model = () => process.env.CLAUDE_MODEL || DEFAULT_MODEL;

export const available = async () =>
  Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim());

export async function summarize(input, { onDelta, onStatus, signal } = {}) {
  const id = model();
  const client = makeClient();
  onStatus?.(`Claude (${id}) が要約しています…`);

  const request = {
    model: id,
    max_tokens: 16_000,
    thinking: { type: 'adaptive' },
    output_config: { effort: process.env.CLAUDE_EFFORT || 'medium' },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: [
        // 同じ動画を数分以内に作り直したときの読み直しを安くする
        { type: 'text', text: buildBody(input), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: INSTRUCTION },
      ],
    }],
  };
  if (SUPPORTS_FALLBACK.has(id)) {
    request.betas = ['server-side-fallback-2026-07-01'];
    request.fallbacks = 'default';
  }

  let text = '';
  let final;
  try {
    const stream = client.beta.messages.stream(request, { signal });
    for await (const event of stream) {
      if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
        onStatus?.('要約の構成を考えています…');
      }
      if (event.type === 'content_block_start' && event.content_block.type === 'text') {
        onStatus?.('要約を書き出しています…');
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        text += event.delta.text;
        onDelta?.(event.delta.text);
      }
    }
    final = await stream.finalMessage();
  } catch (err) {
    throw translate(err);
  }

  if (final.stop_reason === 'refusal') {
    throw new AppError(
      `Claude がこの内容の要約を見送りました（${final.stop_details?.category ?? '理由不明'}）。`,
      'CLAUDE_REFUSAL',
    );
  }
  if (final.stop_reason === 'max_tokens' && !text.trim()) {
    throw new AppError('要約が生成されませんでした。もう一度試してください。', 'EMPTY_SUMMARY');
  }

  const usage = toUsage(final.usage, final.model);
  return {
    text: text.trim(),
    provider: name,
    model: final.model,
    usage,
    cost: usage.estimatedUsd,
    fellBackTo: final.content.find((b) => b.type === 'fallback')?.to?.model ?? null,
    truncated: final.stop_reason === 'max_tokens',
  };
}

function makeClient() {
  try {
    // ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / ant auth login のいずれかから解決される
    return new Anthropic();
  } catch {
    throw new AppError(
      'Claude API の認証情報がありません。無料で使うなら SUMMARY_PROVIDER=claude-code か ollama を選んでください。',
      'NO_ANTHROPIC_CREDENTIALS',
    );
  }
}

function toUsage(u = {}, id) {
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const p = PRICES[id];
  const estimatedUsd = p
    ? Math.round(((input * p.input + output * p.output
        + cacheWrite * p.cacheWrite + cacheRead * p.cacheRead) / 1_000_000) * 10_000) / 10_000
    : null;   // 知らないモデルなら金額は出さない
  return { input, output, cacheWrite, cacheRead, estimatedUsd };
}

function translate(err) {
  if (err?.name === 'AbortError') return err;
  if (err instanceof Anthropic.AuthenticationError) {
    return new AppError('Claude API の認証に失敗しました。ANTHROPIC_API_KEY を確認してください。', 'CLAUDE_AUTH');
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AppError('Claude API のレート上限に達しました。少し待って再試行してください。', 'CLAUDE_RATE_LIMIT');
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new AppError(`Claude へのリクエストが拒否されました: ${err.message}`.slice(0, 400), 'CLAUDE_BAD_REQUEST');
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new AppError('Claude API に接続できませんでした。', 'CLAUDE_UNREACHABLE');
  }
  if (err instanceof Anthropic.APIError) {
    return new AppError(`Claude API がエラーを返しました（${err.status}）: ${err.message}`.slice(0, 400), 'CLAUDE_ERROR');
  }
  return err;
}
