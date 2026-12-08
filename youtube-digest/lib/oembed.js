/**
 * 外部API経由だと動画のタイトルやチャンネル名が返らないので、
 * YouTube の oEmbed（公開・キー不要）で補う。失敗しても処理は止めない。
 */
import { watchUrl } from './youtube.js';

export async function fetchOEmbed(videoId, { timeoutMs = 6000, signal } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const url = new URL('https://www.youtube.com/oembed');
    url.searchParams.set('url', watchUrl(videoId));
    url.searchParams.set('format', 'json');
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const d = await res.json();
    return {
      title: d.title || undefined,
      channel: d.author_name || undefined,
      channelUrl: d.author_url || undefined,
      thumbnail: d.thumbnail_url || undefined,
    };
  } catch {
    return null;   // 取れなければ無くてよい情報
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
