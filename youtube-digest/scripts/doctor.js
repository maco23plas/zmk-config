#!/usr/bin/env node
/** 足りないものを並べる。npm run doctor */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { has } from '../lib/exec.js';
import { describeSetup } from '../lib/transcript.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* ok */ }

const ok = (b) => (b ? '\u001b[32m✓\u001b[0m' : '\u001b[31m✗\u001b[0m');
const s = await describeSetup();
const [ffmpeg, ffprobe] = await Promise.all([has('ffmpeg'), has('ffprobe')]);

console.log('\n── youtube-digest 診断 ──\n');
console.log(`${ok(s.ytdlp)} yt-dlp            ${s.ytdlp ? '' : '→ pip install -U yt-dlp'}`);
console.log(`${ok(ffmpeg && ffprobe)} ffmpeg / ffprobe  ${ffmpeg && ffprobe ? '' : '→ 音声文字起こしに必要 (brew install ffmpeg)'}`);
console.log(`${ok(s.supadata)} SUPADATA_API_KEY  ${s.supadata ? '' : '→ デプロイ時のみ必要 (https://supadata.ai)'}`);
console.log(`${ok(s.anthropicKey)} ANTHROPIC_API_KEY ${s.anthropicKey ? '' : '→ 要約に必要。`ant auth login` でも可'}`);
console.log(`${ok(s.whisperFallback)} 字幕なし動画の対応 ${s.whisperFallback ? '(Whisper)' : '→ ENABLE_WHISPER=1 と OPENAI_API_KEY'}`);
console.log(`\n  字幕の取得元: ${s.active ?? '\u001b[31m未設定\u001b[0m'}`);
console.log(`  優先言語    : ${s.langs.join(', ')}\n`);

if (!s.active) {
  console.log('字幕を取れる手段がありません。ローカルなら yt-dlp を入れてください。\n');
  process.exitCode = 1;
} else if (!s.anthropicKey) {
  console.log('要約には Claude の認証が必要です。`ant auth login` か ANTHROPIC_API_KEY を設定してください。\n');
  process.exitCode = 1;
}
