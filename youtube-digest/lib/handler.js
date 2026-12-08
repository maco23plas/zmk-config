/**
 * ローカルサーバと Vercel の両方から呼ばれるリクエストハンドラ。
 * どちらも Node の req/res なので実装は一つで足りる。
 * 進捗を見せたいので Server-Sent Events で返す。
 */
import { parseVideoId, AppError, estimateDuration } from './youtube.js';
import { getTranscript, describeSetup } from './transcript.js';
import { fetchOEmbed } from './oembed.js';
import { summarize, resolveEngine, describeEngines, vetUserToken } from './summarize.js';
import * as cache from './cache.js';

/** POST /api/digest  body: {url, fresh?} */
export async function handleDigest(req, res) {
  const started = Date.now();
  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, code: 'BAD_BODY' });
  }

  let videoId;
  try {
    videoId = parseVideoId(body?.url);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, code: err.code ?? 'BAD_URL' });
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (type, data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
  };

  // 接続を生かしておくためのコメント行（15秒ごと）
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);

  try {
    // 要約するか、どのエンジンでやるかを先に決める（課金の有無がここで決まる）
    const wantSummary = body?.summarize !== false;
    let engine = null;
    let userToken;
    if (wantSummary) {
      engine = await resolveEngine(body?.engine);
      if (!engine) {
        send('status', { stage: 'summary', message: '要約エンジンが無いため、文字起こしのみ取得します。' });
      }
    }

    const hit = body?.fresh ? null : await cache.get(videoId);

    // ── 文字起こし（キャッシュがあれば使い回す。ここは何度使っても無料）──
    let meta, source, segments;
    if (hit) {
      send('status', { stage: 'cache', message: '保存済みの文字起こしを使います。' });
      ({ meta, source, segments } = hit);
      send('meta', { meta, source, cached: true, savedAt: hit.savedAt });
      send('transcript', { segments });
    } else {
      send('status', { stage: 'transcript', message: '文字起こしを取得しています…' });
      const result = await getTranscript(videoId, {
        signal: controller.signal,
        onStatus: (message) => send('status', { stage: 'transcript', message }),
      });
      segments = result.segments;
      source = result.source;
      meta = { ...result.meta, videoId };
      if (!meta.duration) meta.duration = estimateDuration(segments);
      // 外部API経由だとタイトル等が無いので、公開の oEmbed で補う（失敗は無視）
      if (!meta.title) {
        const extra = await fetchOEmbed(videoId, { signal: controller.signal });
        if (extra) Object.assign(meta, extra, { videoId, url: meta.url });
      }
      send('meta', { meta, source });
      send('transcript', { segments });
    }

    // ── 要約 ──
    let summary = null;
    const reusable = hit?.summary && (!engine || hit.engine === engine.name);
    if (!engine) {
      // 要約しない。文字起こしだけで完了。
    } else if (reusable) {
      send('summary', { delta: hit.summary });
      summary = { text: hit.summary, provider: hit.engine, model: hit.model, usage: hit.usage, cost: hit.cost ?? 0 };
    } else {
      // トークンの採否は、実際にエンジンを呼ぶ直前に決める。
      // ここで断っても、無料の文字起こしはすでに手元に届いている。
      userToken = vetUserToken(body?.token, engine);
      send('status', { stage: 'summary', message: '要約を作っています…' });
      summary = await summarize({ segments, meta, source }, {
        engine, userToken,
        signal: controller.signal,
        onStatus: (message) => send('status', { stage: 'summary', message }),
        onDelta: (delta) => send('summary', { delta }),
      });
    }

    if (!hit || (summary && !reusable)) {
      await cache.set(videoId, {
        meta, source, segments,
        summary: summary?.text ?? hit?.summary ?? null,
        engine: summary?.provider ?? hit?.engine ?? null,
        model: summary?.model ?? hit?.model ?? null,
        usage: summary?.usage ?? null,
        cost: summary?.cost ?? 0,
      });
    }

    send('done', {
      summarized: Boolean(summary),
      engine: summary?.provider ?? null,
      engineLabel: engine?.label ?? null,
      free: engine ? engine.free : true,
      billedTo: summary?.billedTo ?? null,
      model: summary?.model ?? null,
      usage: summary?.usage ?? null,
      cost: summary?.cost ?? 0,
      fellBackTo: summary?.fellBackTo ?? null,
      truncated: summary?.truncated ?? false,
      cached: Boolean(hit) && Boolean(reusable || !engine),
      elapsedMs: Date.now() - started,
    });
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) return end(res, ping);
    const known = err instanceof AppError;
    if (!known) console.error('[digest]', err);
    send('error', {
      message: known ? err.message : `処理中にエラーが起きました: ${err?.message ?? err}`,
      code: err?.code ?? 'INTERNAL',
      hint: err?.hint,
    });
  }
  return end(res, ping);
}

/** GET /api/health — いま何が使える状態かを返す */
export async function handleHealth(_req, res) {
  try {
    const [setup, summary] = await Promise.all([describeSetup(), describeEngines()]);
    sendJson(res, 200, { ok: true, setup: { ...setup, summary } });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
  }
}

/** GET /api/history — 直近処理した動画 */
export async function handleHistory(_req, res) {
  sendJson(res, 200, { items: await cache.list() });
}

function end(res, ping) {
  clearInterval(ping);
  if (!res.writableEnded) res.end();
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJson(req, limit = 64 * 1024) {
  // Vercel は body を先に組み立てて渡してくることがある
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      try { return Promise.resolve(JSON.parse(req.body)); }
      catch { return Promise.reject(new AppError('JSONとして読めませんでした。', 'BAD_BODY')); }
    }
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > limit) {
        reject(new AppError('リクエストが大きすぎます。', 'BODY_TOO_LARGE'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new AppError('JSONとして読めませんでした。', 'BAD_BODY')); }
    });
    req.on('error', reject);
  });
}
