/** YouTube が返す各字幕フォーマットを {start,dur,text}[] に変換する。 */
import { normalizeSegments } from './youtube.js';

/** json3: {"events":[{tStartMs,dDurationMs,segs:[{utf8}]}]} */
export function parseJson3(raw) {
  const data = JSON.parse(raw);
  const segs = [];
  for (const ev of data.events ?? []) {
    if (!ev.segs) continue;
    const text = ev.segs.map((s) => s.utf8 ?? '').join('');
    if (!text.trim()) continue;
    segs.push({
      start: (ev.tStartMs ?? 0) / 1000,
      dur: ev.dDurationMs ? ev.dDurationMs / 1000 : undefined,
      text,
    });
  }
  return normalizeSegments(segs);
}

const hmsToSec = (h, m, s, ms) =>
  Number(h || 0) * 3600 + Number(m || 0) * 60 + Number(s || 0) + Number(ms || 0) / 1000;

/** WebVTT / SRT */
export function parseVtt(raw) {
  const out = [];
  const cue = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
  const lines = String(raw).replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(cue);
    if (!m) continue;
    const start = hmsToSec(m[1], m[2], m[3], m[4]);
    const end = hmsToSec(m[5], m[6], m[7], m[8]);
    const body = [];
    for (let j = i + 1; j < lines.length && lines[j].trim() !== '' && !cue.test(lines[j]); j++) {
      body.push(lines[j]);
      i = j;
    }
    const text = body.join(' ');
    if (text.trim()) out.push({ start, dur: Math.max(0, end - start), text });
  }
  return normalizeSegments(out);
}

/** srv1: <transcript><text start="0" dur="2">…</text></transcript> */
export function parseSrv1(raw) {
  const out = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = Number(m[1].match(/\bstart="([\d.]+)"/)?.[1] ?? 0);
    const dur = Number(m[1].match(/\bdur="([\d.]+)"/)?.[1] ?? 0) || undefined;
    out.push({ start, dur, text: m[2] });
  }
  return normalizeSegments(out);
}

/** srv2/srv3/ttml: <p t="0" d="2000">…</p> */
export function parseSrv3(raw) {
  const out = [];
  const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(raw))) {
    const a = m[1];
    const tMs = a.match(/\bt="(\d+)"/)?.[1];
    const begin = a.match(/\bbegin="([^"]+)"/)?.[1];
    let start = 0;
    if (tMs != null) start = Number(tMs) / 1000;
    else if (begin) {
      const b = begin.match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/);
      if (b) start = hmsToSec(b[1], b[2], b[3], b[4]);
      else start = Number(begin.replace(/s$/, '')) || 0;
    }
    const dMs = a.match(/\bd="(\d+)"/)?.[1];
    out.push({
      start,
      dur: dMs ? Number(dMs) / 1000 : undefined,
      text: m[2].replace(/<\/?s\b[^>]*>/g, ''),
    });
  }
  return normalizeSegments(out);
}

/** 拡張子から適切なパーサを選ぶ。 */
export function parseSubtitle(raw, ext) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (e === 'json3' || e === 'json' || raw.trimStart().startsWith('{')) return parseJson3(raw);
  if (e === 'vtt' || e === 'srt' || raw.trimStart().startsWith('WEBVTT')) return parseVtt(raw);
  if (e === 'srv1' || raw.includes('<transcript')) return parseSrv1(raw);
  return parseSrv3(raw);
}
