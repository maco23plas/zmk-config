/** 手元の Ollama に要約させる。完全に無料・オフラインで動く。 */
import { AppError } from '../youtube.js';
import { SYSTEM, buildBody, INSTRUCTION } from './prompt.js';

export const name = 'ollama';
export const label = 'Ollama（ローカル・完全無料）';
export const free = true;

const HOST = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = () => process.env.OLLAMA_MODEL || 'qwen2.5:7b';

export async function available() {
  try {
    const res = await fetch(`${HOST}/api/tags`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function summarize(input, { onDelta, onStatus, signal } = {}) {
  const model = MODEL();
  onStatus?.(`Ollama (${model}) が要約しています…`);

  let res;
  try {
    res = await fetch(`${HOST}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        model,
        stream: true,
        options: { temperature: 0.3 },
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `${buildBody(input)}\n\n${INSTRUCTION}` },
        ],
      }),
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new AppError(`Ollama に接続できませんでした（${HOST}）。`, 'OLLAMA_UNREACHABLE');
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 404) {
      throw new AppError(`Ollama にモデル ${model} がありません。\`ollama pull ${model}\` を実行してください。`, 'OLLAMA_NO_MODEL');
    }
    throw new AppError(`Ollama がエラーを返しました（${res.status}）: ${body.slice(0, 200)}`, 'OLLAMA_ERROR');
  }

  // 1行1JSON で届く
  let text = '';
  let buf = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.error) throw new AppError(`Ollama: ${obj.error}`, 'OLLAMA_ERROR');
      const chunk = obj.message?.content ?? '';
      if (chunk) { text += chunk; onDelta?.(chunk); }
    }
  }

  if (!text.trim()) throw new AppError('Ollama から要約が返りませんでした。', 'EMPTY_SUMMARY');
  return { text: text.trim(), provider: name, model, usage: null, cost: 0 };
}
