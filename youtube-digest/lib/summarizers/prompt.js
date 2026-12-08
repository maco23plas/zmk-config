/** 要約エンジン共通のプロンプト。どのエンジンでも同じ見出し構成になるようにする。 */
import { formatTime, segmentsToPlainText } from '../youtube.js';

/** 変動する値を入れないこと（Anthropic API ではここがキャッシュの先頭になる）。 */
export const SYSTEM = `あなたは動画の内容を日本語で整理する編集者です。与えられるのは YouTube 動画の文字起こしで、[0:00] のような再生位置の目印が挟まっています。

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

const INSTRUCTION = '上記の文字起こしを、指示された見出し構成でまとめてください。';

/** 動画の素性を数行にまとめる。 */
export function buildHeader(meta, source) {
  return [
    meta?.title && `タイトル: ${meta.title}`,
    meta?.channel && `チャンネル: ${meta.channel}`,
    meta?.duration && `長さ: ${formatTime(meta.duration)}`,
    source?.kind === 'whisper'
      ? '文字起こし: 音声から自動生成（誤変換あり）'
      : source?.auto
        ? '文字起こし: YouTube自動字幕（誤変換あり）'
        : '文字起こし: 投稿者による字幕',
  ].filter(Boolean).join('\n');
}

/** 文字起こし本体（Anthropic ではここに cache_control を付ける）。 */
export function buildBody({ segments, meta, source }) {
  return `${buildHeader(meta, source)}\n\n--- 文字起こし ---\n${segmentsToPlainText(segments)}`;
}

/** システムプロンプトを別送りできないエンジン向けの、全部入り1本のテキスト。 */
export function buildSinglePrompt(input) {
  return `${SYSTEM}\n\n---\n\n${buildBody(input)}\n\n${INSTRUCTION}`;
}

export { INSTRUCTION };
