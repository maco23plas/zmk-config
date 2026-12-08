/* YouTube Digest — クライアント側。
   SSE を fetch で読み、要約はストリームしながら描画する。
   Markdown は依存なしの小さなレンダラで、必ずエスケープしてから組み立てる。 */

const $ = (id) => document.getElementById(id);
const el = {
  form: $('form'), url: $('url'), go: $('go'), hint: $('hint'),
  progress: $('progress'), progressMsg: $('progressMsg'), steps: $('steps'), cancel: $('cancel'),
  error: $('error'), errorMsg: $('errorMsg'), errorHint: $('errorHint'),
  result: $('result'), title: $('title'), channel: $('channel'),
  duration: $('duration'), sourceChip: $('sourceChip'), cachedChip: $('cachedChip'),
  usage: $('usage'), summary: $('summary'), transcript: $('transcript'),
  segCount: $('segCount'), find: $('find'), findCount: $('findCount'),
  download: $('download'), refresh: $('refresh'),
  historyBox: $('historyBox'), history: $('history'),
  engine: $('engine'), engineNote: $('engineNote'),
  tokenRow: $('tokenRow'), token: $('token'), tokenClear: $('tokenClear'),
  setupLink: $('setupLink'), setupDialog: $('setupDialog'), setupBody: $('setupBody'),
};

const state = {
  videoId: null, meta: null, source: null,
  segments: [], summary: '', usage: null, model: null,
  controller: null, running: false,
};

/* ───────────────────────── Markdown ───────────────────────── */

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const TIME = /\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g;

const toSeconds = (hms) => hms.split(':').map(Number)
  .reduce((acc, n) => acc * 60 + n, 0);

/** エスケープ済みテキストに、太字・コード・再生位置ボタンを足す。 */
function inline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(TIME, (_, t) => `<button type="button" class="seek" data-t="${toSeconds(t)}">${t}</button>`);
}

/** Claude が出す見出し＋箇条書きの範囲だけを扱う、最小の Markdown 描画。 */
function renderMarkdown(md) {
  const lines = escapeHtml(md).split('\n');
  const out = [];
  let list = null;      // 'ul' | 'ol' | null
  let para = [];

  const flushPara = () => {
    if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; }
  };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };

  for (const raw of lines) {
    const line = raw.trimEnd();

    if (!line.trim()) { flushPara(); closeList(); continue; }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flushPara(); closeList();
      const level = Math.min(Math.max(h[1].length, 2), 4);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      continue;
    }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const want = ul ? 'ul' : 'ol';
      if (list !== want) { closeList(); out.push(`<${want}>`); list = want; }
      out.push(`<li>${inline((ul ?? ol)[1])}</li>`);
      continue;
    }

    closeList();
    para.push(line.trim());
  }
  flushPara(); closeList();
  return out.join('\n');
}

/* ───────────────────────── プレーヤー ───────────────────────── */

const yt = { player: null, ready: false, usingApi: false, pending: null };

function loadYouTubeApi() {
  if (window.YT?.Player || document.getElementById('yt-api')) return;
  const s = document.createElement('script');
  s.id = 'yt-api';
  s.src = 'https://www.youtube.com/iframe_api';
  s.async = true;
  s.onerror = () => { yt.usingApi = false; };
  document.head.append(s);
}
window.onYouTubeIframeAPIReady = () => { if (state.videoId) mountPlayer(state.videoId); };

function mountPlayer(videoId) {
  const host = $('player');
  if (!host) return;
  if (window.YT?.Player) {
    yt.ready = false;
    yt.usingApi = true;
    host.replaceChildren();
    yt.player = new YT.Player(host, {
      videoId,
      playerVars: { rel: 0, modestbranding: 1, playsinline: 1 },
      events: {
        onReady: () => {
          yt.ready = true;
          if (yt.pending != null) { seek(yt.pending); yt.pending = null; }
        },
      },
    });
  } else {
    // API が読めない環境では素の埋め込みにする（シークは新規タブで代替）
    yt.usingApi = false;
    const frame = document.createElement('iframe');
    frame.src = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?rel=0&playsinline=1`;
    frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture';
    frame.allowFullscreen = true;
    frame.title = 'YouTube プレーヤー';
    host.replaceWith(frame);
    frame.id = 'player';
  }
}

function seek(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  if (yt.usingApi && yt.player?.seekTo) {
    if (!yt.ready) { yt.pending = sec; return; }
    yt.player.seekTo(sec, true);
    yt.player.playVideo?.();
    document.querySelector('.player-frame')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else if (state.videoId) {
    window.open(`https://www.youtube.com/watch?v=${state.videoId}&t=${sec}s`, '_blank', 'noopener');
  }
}

// 要約・文字起こし内の時刻ボタンはまとめて拾う
document.addEventListener('click', (ev) => {
  const btn = ev.target.closest?.('.seek');
  if (btn) { ev.preventDefault(); seek(btn.dataset.t); }
});

/* ───────────────────────── SSE ───────────────────────── */

async function* readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;   // ": ping" は無視
        try { yield JSON.parse(line.slice(5).trim()); } catch { /* 壊れた行は捨てる */ }
      }
    }
  }
}

/* ───────────────────────── 実行 ───────────────────────── */

async function run(input, { fresh = false } = {}) {
  if (state.running) return;
  const raw = String(input ?? '').trim();
  if (!raw) { el.url.focus(); return; }

  state.running = true;
  state.controller = new AbortController();
  state.summary = '';
  state.segments = [];
  state.usage = null;
  state.meta = null;

  el.go.disabled = true;
  el.error.hidden = true;
  el.result.hidden = true;
  el.progress.hidden = false;
  el.summary.replaceChildren();
  el.transcript.replaceChildren();
  el.cachedChip.hidden = true;
  setStep('transcript', 'active');
  setStep('summary', 'pending');
  el.progressMsg.textContent = '文字起こしを取得しています…';

  const choice = el.engine.value;
  const userToken = el.tokenRow.hidden ? '' : el.token.value.trim();
  let painting = false;
  const paintSummary = () => {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      el.summary.innerHTML = renderMarkdown(state.summary)
        + (state.running ? '<span class="caret"></span>' : '');
    });
  };

  try {
    const res = await fetch('/api/digest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: raw, fresh,
        summarize: choice !== 'none',
        engine: choice === 'auto' || choice === 'none' ? undefined : choice,
        token: userToken || undefined,
      }),
      signal: state.controller.signal,
    });

    if (!res.ok || !res.body) {
      const info = await res.json().catch(() => ({}));
      throw new Error(info.error ?? `サーバがエラーを返しました（${res.status}）`);
    }

    for await (const ev of readSse(res)) {
      if (ev.type === 'status') {
        el.progressMsg.textContent = ev.message;
        if (ev.stage === 'summary') { setStep('transcript', 'done'); setStep('summary', 'active'); }
      } else if (ev.type === 'meta') {
        state.meta = ev.meta;
        state.source = ev.source;
        state.videoId = ev.meta.videoId;
        showMeta(ev);
        el.result.hidden = false;
        mountPlayer(ev.meta.videoId);
        if (location.hash.slice(1) !== ev.meta.videoId) {
          history.replaceState(null, '', `#${ev.meta.videoId}`);
        }
      } else if (ev.type === 'transcript') {
        state.segments = ev.segments ?? [];
        renderTranscript();
      } else if (ev.type === 'summary') {
        state.summary += ev.delta;
        paintSummary();
      } else if (ev.type === 'done') {
        el.progress.hidden = true;
        state.usage = ev.usage;
        state.model = ev.model;
        setStep('transcript', 'done');
        setStep('summary', 'done');
        showUsage(ev);
      } else if (ev.type === 'error') {
        throw Object.assign(new Error(ev.message), { hint: ev.hint, code: ev.code });
      }
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showError(err);
  } finally {
    state.running = false;
    state.controller = null;
    el.go.disabled = false;
    el.progress.hidden = true;
    paintSummary();
    loadHistory();
  }
}

function setStep(step, stateName) {
  const li = el.steps.querySelector(`[data-step="${step}"]`);
  if (li) li.dataset.state = stateName;
}

function showMeta({ meta, source, cached, savedAt }) {
  el.title.textContent = meta.title ?? `動画 ${meta.videoId}`;
  if (meta.channel) {
    el.channel.textContent = meta.channel;
    el.channel.href = meta.channelUrl ?? `https://www.youtube.com/watch?v=${meta.videoId}`;
    el.channel.hidden = false;
  } else {
    el.channel.hidden = true;
  }
  el.duration.textContent = meta.duration ? formatTime(meta.duration) : '';
  el.duration.hidden = !meta.duration;

  const label = source?.kind === 'whisper'
    ? `音声から文字起こし（${source.model ?? 'whisper'}）`
    : source?.auto ? `自動字幕${source.lang ? ` / ${source.lang}` : ''}`
      : `字幕${source?.lang ? ` / ${source.lang}` : ''}`;
  el.sourceChip.textContent = label;
  el.sourceChip.hidden = !source;

  el.cachedChip.hidden = !cached;
  if (cached && savedAt) {
    el.cachedChip.title = `${new Date(savedAt).toLocaleString('ja-JP')} に取得`;
  }
  el.usage.textContent = '';
}

function showUsage(ev) {
  const bits = [];
  if (!ev.summarized) {
    bits.push('文字起こしのみ（要約なし）');
  } else {
    if (ev.engineLabel) bits.push(ev.engineLabel);
    if (ev.billedTo === 'user') bits.push('あなたの契約で実行');
    if (ev.model && ev.model !== 'claude-code') bits.push(ev.model);
  }
  if (ev.usage) {
    const u = ev.usage;
    bits.push(`入力 ${u.input.toLocaleString()} / 出力 ${u.output.toLocaleString()} トークン`);
    if (u.cacheRead) bits.push(`キャッシュ読み ${u.cacheRead.toLocaleString()}`);
  }
  // かかった費用をはっきり出す
  if (ev.summarized) bits.push(ev.cost ? `約 $${ev.cost.toFixed(4)}` : '費用 $0');
  if (ev.elapsedMs) bits.push(`${(ev.elapsedMs / 1000).toFixed(1)} 秒`);
  if (ev.cached) bits.push('キャッシュから');
  if (ev.fellBackTo) bits.push(`※ ${ev.fellBackTo} で再実行`);
  if (ev.truncated) bits.push('※ 出力が上限に達しました');
  el.usage.textContent = bits.join(' · ');
}

function showError(err) {
  el.error.hidden = false;
  el.errorMsg.textContent = err.message ?? String(err);
  el.errorHint.hidden = !err.hint;
  el.errorHint.textContent = err.hint ?? '';
  el.error.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ───────────────────────── 文字起こし ───────────────────────── */

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

function renderTranscript() {
  const frag = document.createDocumentFragment();
  for (const seg of state.segments) {
    const li = document.createElement('li');
    const t = document.createElement('span');
    t.className = 't';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'seek';
    b.dataset.t = String(Math.floor(seg.start));
    b.textContent = formatTime(seg.start);
    t.append(b);
    const s = document.createElement('span');
    s.className = 's';
    s.textContent = seg.text;
    li.append(t, s);
    frag.append(li);
  }
  el.transcript.replaceChildren(frag);
  el.segCount.textContent = state.segments.length ? `(${state.segments.length})` : '';
  el.find.value = '';
  el.findCount.textContent = '';
}

el.find.addEventListener('input', () => {
  const q = el.find.value.trim().toLowerCase();
  const rows = [...el.transcript.children];
  if (!q) {
    rows.forEach((li, i) => {
      li.hidden = false;
      li.querySelector('.s').textContent = state.segments[i].text;
    });
    el.findCount.textContent = '';
    return;
  }
  let hits = 0;
  rows.forEach((li, i) => {
    const text = state.segments[i].text;
    const at = text.toLowerCase().indexOf(q);
    li.hidden = at === -1;
    const cell = li.querySelector('.s');
    if (at === -1) { cell.textContent = text; return; }
    hits++;
    // mark は組み立てて入れる（テキストは textContent 経由なので安全）
    cell.replaceChildren();
    let pos = 0;
    const low = text.toLowerCase();
    for (;;) {
      const idx = low.indexOf(q, pos);
      if (idx === -1) { cell.append(text.slice(pos)); break; }
      cell.append(text.slice(pos, idx));
      const mk = document.createElement('mark');
      mk.textContent = text.slice(idx, idx + q.length);
      cell.append(mk);
      pos = idx + q.length;
    }
  });
  el.findCount.textContent = `${hits} 件`;
});

/* ───────────────────────── 操作 ───────────────────────── */

el.form.addEventListener('submit', (e) => { e.preventDefault(); run(el.url.value); });
el.cancel.addEventListener('click', () => state.controller?.abort());
el.refresh.addEventListener('click', () => run(el.url.value || state.meta?.url, { fresh: true }));

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t === tab;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', String(on));
      $(`panel-${t.dataset.tab}`).hidden = !on;
    });
  });
});

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const text = btn.dataset.copy === 'summary' ? state.summary
      : btn.dataset.copy === 'prompt' ? promptText()
      : transcriptText();
    if (!text) return;
    const label = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'コピーしました';
    } catch {
      btn.textContent = 'コピーできませんでした';
    }
    setTimeout(() => { btn.textContent = label; }, 1600);
  });
});

const transcriptText = () =>
  state.segments.map((s) => `[${formatTime(s.start)}] ${s.text}`).join('\n');

/** 自分のClaude（claude.ai / Claude Code）に貼るだけで要約できる形。追加課金なしの道。 */
const promptText = () => [
  '以下はYouTube動画の文字起こしです。[0:00] は再生位置の目印です。',
  '次の見出しで日本語にまとめてください:「ひとことで」「要点（箇条書き5〜8個）」',
  '「章立て（- [0:00] 見出し — 一行説明 の形式）」「用語・固有名詞」「結論と示唆」。',
  '文字起こしに無いことは足さないでください。',
  '',
  state.meta?.title ? `タイトル: ${state.meta.title}` : null,
  state.meta?.url ? `URL: ${state.meta.url}` : null,
  '',
  '--- 文字起こし ---',
  transcriptText(),
].filter((x) => x !== null).join('\n');

el.download.addEventListener('click', () => {
  if (!state.meta) return;
  const m = state.meta;
  const body = [
    `# ${m.title ?? m.videoId}`, '',
    m.channel ? `- チャンネル: ${m.channel}` : null,
    m.duration ? `- 長さ: ${formatTime(m.duration)}` : null,
    `- URL: ${m.url}`,
    state.model ? `- 要約モデル: ${state.model}` : null,
    '', '---', '', state.summary, '', '---', '', '## 文字起こし（全文）', '',
    transcriptText(),
  ].filter((x) => x !== null).join('\n');

  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([body], { type: 'text/markdown;charset=utf-8' }));
  a.download = `${(m.title ?? m.videoId).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

/* ───────────────────────── 履歴・設定 ───────────────────────── */

async function loadHistory() {
  try {
    const { items } = await (await fetch('/api/history')).json();
    if (!items?.length) { el.historyBox.hidden = true; return; }
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const t = document.createElement('span');
      t.className = 'h-title';
      t.textContent = it.title ?? it.videoId;
      const sub = document.createElement('span');
      sub.className = 'h-sub';
      sub.textContent = [it.channel, it.duration ? formatTime(it.duration) : null]
        .filter(Boolean).join(' · ');
      b.append(t, sub);
      b.addEventListener('click', () => {
        el.url.value = `https://www.youtube.com/watch?v=${it.videoId}`;
        run(el.url.value);
      });
      li.append(b);
      frag.append(li);
    }
    el.history.replaceChildren(frag);
    el.historyBox.hidden = false;
  } catch { el.historyBox.hidden = true; }
}

el.setupLink.addEventListener('click', async (e) => {
  e.preventDefault();
  el.setupBody.textContent = '読み込み中…';
  el.setupDialog.showModal();
  try {
    const { setup } = await (await fetch('/api/health')).json();
    const yn = (b) => `<span class="${b ? 'yes' : 'no'}">${b ? '利用可' : '未設定'}</span>`;
    el.setupBody.innerHTML = `
      <dl>
        <dt>字幕の取得元</dt><dd>${setup.active ? `<code>${escapeHtml(setup.active)}</code>` : '<span class="no">なし</span>'}</dd>
        <dt>yt-dlp</dt><dd>${yn(setup.ytdlp)}</dd>
        <dt>外部API</dt><dd>${yn(setup.supadata)}</dd>
        <dt>音声文字起こし</dt><dd>${yn(setup.whisperFallback)}</dd>
        <dt>Claude</dt><dd>${yn(setup.anthropicKey)}</dd>
        <dt>優先言語</dt><dd>${escapeHtml(setup.langs.join(', '))}</dd>
      </dl>
      <p>設定は <code>.env</code> で変更できます。<code>npm run doctor</code> でも同じ内容を確認できます。</p>`;
  } catch {
    el.setupBody.textContent = '設定を取得できませんでした。';
  }
});

/* ───────────────────────── 要約エンジンの選択 ───────────────────────── */

const ENGINE_KEY = 'ytd.engine';

async function initEngines() {
  try {
    const saved = localStorage.getItem(ENGINE_KEY);
    if (saved) el.engine.value = saved;
  } catch { /* localStorage が使えなくても困らない */ }

  try {
    const { setup } = await (await fetch('/api/health')).json();
    const byKey = Object.fromEntries((setup.summary?.engines ?? []).map((e) => [e.key, e]));
    for (const opt of el.engine.options) {
      const info = byKey[opt.value];
      if (!info) continue;                       // auto / none は常に選べる
      opt.disabled = !info.available;
      if (!info.available) opt.textContent += '（未設定）';
    }
    // 選ばれているものが使えないなら auto に戻す
    if (el.engine.selectedOptions[0]?.disabled) el.engine.value = 'auto';
    el.engine.dataset.active = setup.summary?.active ?? 'none';
    setupTokenField(setup.summary?.userTokens ?? 'off');
  } catch { /* 取れなくても既定のまま使える */ }
  noteEngine();
}

const TOKEN_KEY = 'ytd.token';

/** サーバが各自のトークンを受け付ける設定のときだけ、入力欄を出す。 */
function setupTokenField(policy) {
  if (policy === 'off') { el.tokenRow.hidden = true; return; }
  el.tokenRow.hidden = false;
  el.tokenRow.dataset.policy = policy;
  if (policy === 'required') el.token.required = true;
  try {
    const saved = localStorage.getItem(TOKEN_KEY);
    if (saved) el.token.value = saved;
  } catch { /* 保存が使えなくても手入力で使える */ }
}

el.token?.addEventListener('change', () => {
  const v = el.token.value.trim();
  try {
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 保存できなくても今回の実行には使える */ }
});

el.tokenClear?.addEventListener('click', () => {
  el.token.value = '';
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  el.token.focus();
});

function noteEngine() {
  const v = el.engine.value;
  const active = el.engine.dataset.active ?? '';
  const paid = v === 'anthropic';
  el.engineNote.className = `engine-note ${paid ? 'paid' : 'free'}`;
  el.engineNote.textContent =
    v === 'none' ? '費用 $0 — 文字起こしだけ取得します'
    : paid ? '従量課金 — 10分の動画で $0.05 前後かかります'
    : v === 'auto' ? (active === 'anthropic'
        ? '無料の手段が無いため Anthropic API（従量課金）を使います'
        : active === 'none'
          ? '要約エンジンが無いため文字起こしのみになります'
          : '費用 $0')
    : '費用 $0';
  try { localStorage.setItem(ENGINE_KEY, v); } catch { /* 保存できなくてもよい */ }
}

el.engine.addEventListener('change', noteEngine);

/* ───────────────────────── 起動 ───────────────────────── */

loadYouTubeApi();
loadHistory();
await initEngines();

const fromHash = location.hash.slice(1);
if (/^[A-Za-z0-9_-]{11}$/.test(fromHash)) {
  el.url.value = `https://www.youtube.com/watch?v=${fromHash}`;
  run(el.url.value);
} else {
  el.url.focus();
}
