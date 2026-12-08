/**
 * テスト用の偽の上流API。
 *  /v1/transcript  … Supadata のドキュメント通りの応答を返す
 *  /v1/messages    … Anthropic Messages のストリーミング形式を返す
 * 本物のプロバイダ・要約コード・ハンドラをそのまま通して検証するためのもの。
 */
import { createServer } from 'node:http';

const LINES = [
  '今日はプロンプトキャッシュの話をします',
  'まず結論から言うと、入力の並び順が一番効きます',
  'キャッシュは前方一致なので、先頭が1バイト変わると全部無効になります',
  'つまり固定の指示を先に置いて、変わるものを後ろに回す',
  'システムプロンプトにタイムスタンプを入れると毎回ミスします',
  'これは実際にやりがちな失敗です',
  '次にブレークポイントの位置です',
  '1リクエストに4つまで置けます',
  '最小のキャッシュ長はモデルによって512から4096トークンです',
  'それより短いと黙ってキャッシュされません',
  'ここが分かりにくいところですね',
  '効いているかどうかは usage を見ます',
  'cache_read_input_tokens がゼロのままなら、どこかで無効化されています',
  'ツールの定義順がリクエストごとに変わっているケースが多いです',
  'JSONのキー順も揃えてください',
  'さて、コストの話に移ります',
  'キャッシュ書き込みは通常の1.25倍かかります',
  '読み出しは10分の1です',
  'なので2回以上読む見込みがあるなら得になります',
  '1回しか読まないなら、むしろ損です',
  '会話が続くアプリでは、ほぼ確実に得します',
  '最後にまとめます',
  '固定を前、変動を後ろ',
  'ブレークポイントは4つまで',
  'usage で必ず確認する',
  '以上です、ありがとうございました',
];

const SUMMARY = `## ひとことで
プロンプトキャッシュを効かせるには「固定の内容を前、変動する内容を後ろ」に置くことが最重要で、効果は必ず usage の cache_read_input_tokens で確認する、という解説動画です。

## 要点
- キャッシュは**前方一致**で判定されるため、先頭が1バイト変わるとそれ以降が全て無効になる。
- 固定の指示を先頭に、リクエストごとに変わる内容を末尾に配置する。
- システムプロンプトにタイムスタンプを入れるのは典型的な失敗例。
- ブレークポイントは1リクエストにつき最大4つ。
- 最小キャッシュ長はモデル次第で512〜4096トークン、下回ると無言で非キャッシュになる。
- 書き込みは通常の1.25倍、読み出しは10分の1なので、2回以上読むなら得。

## 章立て
- [0:00] 導入と結論 — 入力の並び順が最も効くという主張
- [0:45] 前方一致の仕組み — 先頭の変更が全体を無効化する
- [2:00] ブレークポイントの置き方 — 上限4つと最小キャッシュ長
- [3:15] 効果の確認方法 — \`usage\` の読み方と無効化の典型例
- [4:00] コストの損益分岐 — 書き込み1.25倍・読み出し0.1倍
- [5:15] まとめ

## 用語・固有名詞
- 前方一致（prefix match） — 先頭から連続して一致する範囲だけがキャッシュ対象になる判定方式
- \`cache_read_input_tokens\` — キャッシュから読まれたトークン数を示す usage のフィールド

## 結論と示唆
並び順の設計だけでコストが大きく変わるため、プロンプトは「固定」と「変動」に分けて組み立てるべきです。導入後は必ず usage を監視し、ゼロが続く場合はツール定義順やJSONキー順といった見えにくい無効化要因を疑ってください。`;

const segments = LINES.map((text, i) => ({
  text,
  offset: i * 13_000,
  duration: 12_000,
  lang: 'ja',
}));

export function startFakeUpstreams({ port = 0, scenario = 'ok' } = {}) {
  const current = { scenario };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/v1/transcript') {
      if (req.headers['x-api-key'] !== 'test-key') return json(res, 401, { error: 'bad key' });
      if (current.scenario === 'no-captions') { res.statusCode = 206; return res.end('{}'); }
      return json(res, 200, { content: segments, lang: 'ja', availableLangs: ['ja', 'en'] });
    }

    if (url.pathname.startsWith('/v1/messages')) {
      await drain(req);
      if (current.scenario === 'claude-500') return json(res, 500, { error: { message: 'boom' } });
      return streamMessage(res);
    }

    json(res, 404, { error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        summary: SUMMARY,
        segments,
        setScenario: (name) => { current.scenario = name; },
      });
    });
  });
}

/** Anthropic のストリーミングSSEをそのままの形で吐く。 */
async function streamMessage(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

  emit('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_fake', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [], stop_reason: null, stop_sequence: null,
      usage: {
        input_tokens: 4321, output_tokens: 0,
        cache_creation_input_tokens: 3900, cache_read_input_tokens: 0,
      },
    },
  });
  emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

  // 細かく割って、ストリーム描画が動くことを見えるようにする
  for (let i = 0; i < SUMMARY.length; i += 90) {
    emit('content_block_delta', {
      type: 'content_block_delta', index: 0,
      delta: { type: 'text_delta', text: SUMMARY.slice(i, i + 90) },
    });
    await new Promise((r) => setTimeout(r, 8));
  }

  emit('content_block_stop', { type: 'content_block_stop', index: 0 });
  emit('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 980 },
  });
  emit('message_stop', { type: 'message_stop' });
  res.end();
}

const json = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};
const drain = (req) => new Promise((r) => { req.on('data', () => {}); req.on('end', r); req.on('error', r); });

// 単体で起動して手動確認したいとき: node test/fake-upstreams.mjs 4555
if (import.meta.url === `file://${process.argv[1]}`) {
  const { port } = await startFakeUpstreams({ port: Number(process.argv[2] || 4555) });
  console.log(`fake upstreams on http://127.0.0.1:${port}`);
}
