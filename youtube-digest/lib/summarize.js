/**
 * 文字起こしを Claude に渡して概要をまとめさせる。
 * ストリーミングで返すので、長い動画でも書き出しがすぐ始まる。
 */
import Anthropic from '@anthropic-ai/sdk';
import { AppError, segmentsToPlainText, formatTime } from './youtube.js';

export const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';

/** 入力が常識的な範囲を超えたら、黙って切らずに知らせる。 */
const MAX_CHARS = Number(process.env.MAX_TRANSCRIPT_CHARS || 800_000);

/** 1Mトークンあたりの単価（claude-opus-5-5）。概算表示用。 */
const PRICE = { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 };

/**
 * 変動する要素を一切入れないこと。ここが1バイト変わると
 * プロンプトキャッシュが丸ごと無効になる。
 */
const SYSTEM = `あなたは動画の内容を日本語で整理する編集者です。与えられるのは YouTube 動画の文字起こしで、[0:00] のような再生位置の目印が挟まっています。

出力は次の見出しを、この順序で、Markdown で書いてください。

## ひとことで
動画全体を1〜2文で。何の動画で、結論は何かが分かるように。

## 要点
- 箇条書きで5〜8個。各項目は1〜2文。
- 具体的な数字・固有名詞・手順は省かずに残す。

## 章立て
- 話題の切り替わりごとに1行。\`- [0:00] 見出し — 一行説明\` の形式。
- 目印は文字起こしに出てくる値をそのまま使う。推測で作らない。
- 5〜12行程度。

## 用語・固有名詞
- \`- 用語 — 説明\` の形式。動画を見ていない人に必要なものだけ。
- 無ければ「特になし」と書く。

## 結論と示唆
動画の主張と、視聴者が持ち帰れることを2〜4文で。

守ること:
- 文字起こしに無いことを足さない。言及が無い点は「言及なし」と書く。
- 自動字幕は誤変換を含む。文脈から明らかな誤りは直して読み、判断できない固有名詞には「（音声からの推定）」を付ける。
- 文字起こしが断片的で要約に足りない場合は、その旨を最初に1行書いてから、分かる範囲だけをまとめる。
- 前置きや「承知しました」などは書かない。見出しから始める。`;

/**
 * @param {{segments:object[], meta:object, source:object}} input
 * @param {{onDelta?:(t:string)=>void, onStatus?:(s:string)=>void, signal?:AbortSignal}} hooks
 * @returns {Promise<{text:string, usage:object, model:string, fellBackTo:string|null}>}
 */
export async function summarize({ segments, meta, source }, { onDelta, onStatus, signal } = {}) {
  const transcript = segmentsToPlainText(segments);
  if (!transcript) throw new AppError('文字起こしが空でした。', 'EMPTY_TRANSCRIPT');

  if (transcript.length > MAX_CHARS) {
    throw new AppError(
      `文字起こしが${Math.round(transcript.length / 10000)}万字あり、一度に要約できる上限を超えています。`
      + '（勝手に切り捨てると要約が歪むため中断しました。MAX_TRANSCRIPT_CHARS で上限を変えられます。）',
      'TRANSCRIPT_TOO_LONG',
    );
  }

  const client = makeClient();
  onStatus?.('Claude が要約しています…');

  const header = [
    meta?.title && `タイトル: ${meta.title}`,
    meta?.channel && `チャンネル: ${meta.channel}`,
    meta?.duration && `長さ: ${formatTime(meta.duration)}`,
    source?.kind === 'whisper'
      ? '文字起こし: 音声から自動生成（誤変換あり）'
      : source?.auto
        ? '文字起こし: YouTube自動字幕（誤変換あり）'
        : '文字起こし: 投稿者による字幕',
  ].filter(Boolean).join('\n');

  let request = {
    model: MODEL,
    max_tokens: 16_000,
    // 安全性フィルタで断られた場合に、同じ呼び出しの中で別モデルに回す。
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: process.env.CLAUDE_EFFORT || 'medium' },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'text',
          text: `${header}\n\n--- 文字起こし ---\n${transcript}`,
          // 同じ動画を再要約したときに読み直しを安くする。
          cache_control: { type: 'ephemeral' },
        },
        { type: 'text', text: '上記の文字起こしを、指示された見出し構成でまとめてください。' },
      ],
    }],
  };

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

  const fellBackTo = final.content.find((b) => b.type === 'fallback')?.to?.model ?? null;

  return {
    text: text.trim(),
    model: final.model,
    fellBackTo,
    truncated: final.stop_reason === 'max_tokens',
    usage: summarizeUsage(final.usage),
  };
}

function makeClient() {
  try {
    // キーは環境から解決される（ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / ant auth login）
    return new Anthropic();
  } catch (err) {
    throw new AppError(
      'Claude の認証情報が見つかりません。.env に ANTHROPIC_API_KEY を設定するか、`ant auth login` でサインインしてください。',
      'NO_ANTHROPIC_CREDENTIALS',
    );
  }
}

function summarizeUsage(u = {}) {
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const usd =
    (input * PRICE.input + output * PRICE.output
      + cacheWrite * PRICE.cacheWrite + cacheRead * PRICE.cacheRead) / 1_000_000;
  return { input, output, cacheWrite, cacheRead, estimatedUsd: Math.round(usd * 10_000) / 10_000 };
}

function translate(err) {
  if (err?.name === 'AbortError') return err;
  if (err instanceof Anthropic.AuthenticationError) {
    return new AppError(
      'Claude の認証に失敗しました。ANTHROPIC_API_KEY を確認してください。',
      'CLAUDE_AUTH',
    );
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AppError('Claude のレート上限に達しました。少し待って再試行してください。', 'CLAUDE_RATE_LIMIT');
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new AppError(`Claude へのリクエストが拒否されました: ${err.message}`.slice(0, 400), 'CLAUDE_BAD_REQUEST');
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new AppError('Claude に接続できませんでした。ネットワークを確認してください。', 'CLAUDE_UNREACHABLE');
  }
  if (err instanceof Anthropic.APIError) {
    return new AppError(`Claude がエラーを返しました（${err.status}）: ${err.message}`.slice(0, 400), 'CLAUDE_ERROR');
  }
  return err;
}
