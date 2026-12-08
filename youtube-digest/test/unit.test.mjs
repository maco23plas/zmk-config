/** URL解釈と字幕パーサの単体試験。外部通信なし。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVideoId, parseStartSeconds, formatTime,
  normalizeSegments, segmentsToPlainText, estimateDuration, AppError,
} from '../lib/youtube.js';
import { parseJson3, parseVtt, parseSrv1, parseSrv3, parseSubtitle } from '../lib/subtitles.js';
import { pickFile } from '../lib/providers/ytdlp.js';

const ID = 'jNQXAC9IVRw';

test('parseVideoId がYouTubeの各URL形式を受ける', () => {
  for (const u of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?t=42`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}`,
    `https://www.youtube-nocookie.com/embed/${ID}`,
    `youtube.com/watch?v=${ID}&list=PLabc`,
    `  ${ID}  `,
  ]) {
    assert.equal(parseVideoId(u), ID, `${u} を解釈できない`);
  }
});

test('parseVideoId がYouTube以外を拒む', () => {
  for (const u of ['https://example.com/watch?v=' + ID, 'not a url', '', null, 'https://vimeo.com/12345']) {
    assert.throws(() => parseVideoId(u), AppError, `${JSON.stringify(u)} を通してしまった`);
  }
});

test('parseStartSeconds が t= を秒に直す', () => {
  assert.equal(parseStartSeconds(`https://youtu.be/${ID}?t=90`), 90);
  assert.equal(parseStartSeconds(`https://youtu.be/${ID}?t=1h2m3s`), 3723);
  assert.equal(parseStartSeconds(`https://youtu.be/${ID}`), 0);
});

test('formatTime が時分秒を切り替える', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(formatTime(-5), '0:00');
});

test('normalizeSegments が自動字幕の重複を畳み、実体参照を戻す', () => {
  const out = normalizeSegments([
    { start: 0, dur: 2, text: 'hello' },
    { start: 1, dur: 2, text: 'hello there' },     // 前の行を含む → 置き換え
    { start: 2, dur: 2, text: 'hello there' },     // 完全重複 → 捨てる
    { start: 3, dur: 2, text: '&amp;world ' },     // 実体参照と余分な空白
    { start: 9, dur: 2, text: '   ' },             // 空 → 捨てる
    { start: 5, dur: 2, text: '<i>tag</i>付き' },  // タグ除去
  ]);
  assert.deepEqual(out.map((s) => s.text), ['hello there', '&world', 'tag付き']);
  assert.deepEqual(out.map((s) => s.start), [0, 3, 5]);   // 時刻順に並ぶ
});

test('segmentsToPlainText が一定間隔で時刻の目印を入れる', () => {
  const segs = normalizeSegments([
    { start: 0, text: 'a' }, { start: 10, text: 'b' },
    { start: 35, text: 'c' }, { start: 70, text: 'd' },
  ]);
  const text = segmentsToPlainText(segs, { stampEvery: 30 });
  assert.deepEqual(text.match(/\[\d+:\d{2}\]/g), ['[0:00]', '[0:35]', '[1:10]']);
  assert.match(text, /\[0:00\] a b/);
});

test('estimateDuration が最終区間から尺を出す', () => {
  assert.equal(estimateDuration([{ start: 10, dur: 5 }]), 15);
  assert.equal(estimateDuration([]), 0);
});

test('字幕パーサが4形式を同じ形に揃える', () => {
  assert.deepEqual(
    parseJson3(JSON.stringify({ events: [
      { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: 'こん' }, { utf8: 'にちは' }] },
      { tStartMs: 1500, dDurationMs: 1000 },                       // segs 無し → 捨てる
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: '次' }] },
    ] })),
    [{ start: 0, dur: 1.5, text: 'こんにちは' }, { start: 2, dur: 1, text: '次' }],
  );
  assert.deepEqual(
    parseVtt('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nhello\n\n1\n00:01:05.500 --> 00:01:07.000\nworld\nagain\n'),
    [{ start: 0, dur: 2, text: 'hello' }, { start: 65.5, dur: 1.5, text: 'world again' }],
  );
  assert.deepEqual(
    parseSrv1('<transcript><text start="0" dur="2">a&amp;b</text><text start="3" dur="1">c</text></transcript>'),
    [{ start: 0, dur: 2, text: 'a&b' }, { start: 3, dur: 1, text: 'c' }],
  );
  assert.deepEqual(
    parseSrv3('<timedtext><body><p t="0" d="2000"><s>x</s><s> y</s></p><p t="2500" d="500">z</p></body></timedtext>'),
    [{ start: 0, dur: 2, text: 'x y' }, { start: 2.5, dur: .5, text: 'z' }],
  );
});

test('parseSubtitle が中身から形式を見分ける', () => {
  assert.equal(parseSubtitle('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nok\n', 'vtt')[0].text, 'ok');
  assert.equal(parseSubtitle('{"events":[{"tStartMs":0,"segs":[{"utf8":"ok"}]}]}', 'json3')[0].text, 'ok');
  // 拡張子が嘘でも中身で判断する
  assert.equal(parseSubtitle('{"events":[{"tStartMs":0,"segs":[{"utf8":"ok"}]}]}', 'vtt')[0].text, 'ok');
});

test('pickFile が 希望言語 → 手動字幕 → json3 の順で選ぶ', () => {
  assert.equal(pickFile(['sub.en.vtt', 'sub.ja.json3'], ['ja', 'en'], new Set()).lang, 'ja');
  assert.equal(pickFile(['sub.ja-orig.json3', 'sub.ja.vtt'], ['ja'], new Set(['ja'])).ext, 'vtt');
  assert.equal(pickFile(['sub.ja.vtt', 'sub.ja.json3'], ['ja'], new Set()).ext, 'json3');
  assert.equal(pickFile(['sub.en.json3', 'sub.ja-JP.vtt'], ['ja', 'en'], new Set()).lang, 'ja-JP');
  assert.equal(pickFile(['sub.fr.vtt'], ['ja', 'en'], new Set()).lang, 'fr');
});
