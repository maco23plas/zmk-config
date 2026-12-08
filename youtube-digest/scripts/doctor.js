#!/usr/bin/env node
/** 足りないものと、かかる費用を並べる。npm run doctor */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { has } from '../lib/exec.js';
import { describeSetup } from '../lib/transcript.js';
import { describeEngines } from '../lib/summarize.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* ok */ }

const g = (t) => `\u001b[32m${t}\u001b[0m`;
const r = (t) => `\u001b[31m${t}\u001b[0m`;
const dim = (t) => `\u001b[2m${t}\u001b[0m`;
const ok = (b) => (b ? g('✓') : r('✗'));

const [s, sum, ffmpeg] = await Promise.all([describeSetup(), describeEngines(), has('ffmpeg')]);

console.log('\n── 字幕の取得 ──\n');
console.log(`${ok(s.ytdlp)} yt-dlp            ${s.ytdlp ? dim('無料・無制限') : '→ pip install -U yt-dlp'}`);
console.log(`${ok(s.supadata)} 外部API           ${s.supadata ? dim('キーあり（有料）') : dim('デプロイ時のみ必要')}`);
console.log(`\n  使われるのは: ${s.active ? g(s.active) : r('なし（字幕を取得できません）')}`);
console.log(`  優先言語    : ${s.langs.join(', ')}`);

console.log('\n── 要約 ──\n');
for (const e of sum.engines) {
  const tag = e.free ? g('無料') : r('従量課金');
  console.log(`${ok(e.available)} ${e.key.padEnd(12)} ${tag}  ${dim(e.label)}`);
}
const active = sum.active;
console.log(`\n  使われるのは: ${
  active === 'anthropic' ? r('anthropic（課金されます）')
  : active && active !== 'none' ? g(active)
  : r('なし（文字起こしのみになります）')}`);
console.log(`  設定値      : SUMMARY_PROVIDER=${sum.requested}`);

console.log('\n── 字幕が無い動画 ──\n');
console.log(`${ok(ffmpeg)} ffmpeg            ${ffmpeg ? '' : '→ 音声文字起こしに必要'}`);
console.log(`${ok(s.whisperFallback)} 音声→文字起こし   ${
  s.whisperFallback ? r('有効（OpenAI に課金されます）') : dim('無効')}`);

console.log('');
if (!s.active) {
  console.log(r('字幕を取れる手段がありません。') + ' ローカルなら `pip install -U yt-dlp`。\n');
  process.exitCode = 1;
} else if (!active || active === 'none') {
  console.log(dim('要約エンジンが無いので、文字起こしだけ返します。') +
    '\n無料で要約するなら Claude Code を入れるか、`ollama serve` を起動してください。\n');
} else {
  console.log(g('準備できています。') + ' `npm start` で http://localhost:3000\n');
}
