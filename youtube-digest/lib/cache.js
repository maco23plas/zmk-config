/**
 * 済みの結果を動画IDごとに置いておく。再訪が即時になり、
 * Claude と文字起こしAPIの課金も繰り返さない。書けない環境では黙って諦める。
 */
import { mkdir, readFile, writeFile, readdir, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const DIR = process.env.CACHE_DIR
  || (process.env.VERCEL ? join(tmpdir(), 'youtube-digest-cache') : join(process.cwd(), '.cache'));
const TTL_MS = Number(process.env.CACHE_TTL_HOURS || 24 * 30) * 3600 * 1000;
const ENABLED = process.env.CACHE !== '0';

const file = (id) => join(DIR, `${encodeURIComponent(id)}.json`);

export async function get(videoId) {
  if (!ENABLED) return null;
  try {
    const raw = await readFile(file(videoId), 'utf8');
    const entry = JSON.parse(raw);
    if (!entry?.savedAt || Date.now() - entry.savedAt > TTL_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

export async function set(videoId, value) {
  if (!ENABLED) return;
  try {
    await mkdir(DIR, { recursive: true });
    await writeFile(file(videoId), JSON.stringify({ ...value, savedAt: Date.now() }), 'utf8');
  } catch {
    /* 書けないなら無しで続行 */
  }
}

export async function remove(videoId) {
  try { await rm(file(videoId), { force: true }); } catch { /* ignore */ }
}

/** 最近処理した動画の一覧（履歴表示用）。 */
export async function list(limit = 24) {
  if (!ENABLED) return [];
  try {
    const files = await readdir(DIR);
    const entries = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const path = join(DIR, f);
      const { mtimeMs } = await stat(path);
      const e = JSON.parse(await readFile(path, 'utf8'));
      if (!e?.savedAt || Date.now() - e.savedAt > TTL_MS) continue;
      entries.push({
        videoId: e.meta?.videoId,
        title: e.meta?.title,
        channel: e.meta?.channel,
        duration: e.meta?.duration,
        thumbnail: e.meta?.thumbnail,
        savedAt: e.savedAt,
        mtimeMs,
      });
    }
    return entries.sort((a, b) => b.savedAt - a.savedAt).slice(0, limit);
  } catch {
    return [];
  }
}
