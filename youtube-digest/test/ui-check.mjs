/**
 * UIをブラウザで実際に操作して確認する（任意）。
 *   npm i -D playwright && npx playwright install chromium
 *   node test/ui-check.mjs
 * playwright が無ければ何もせず終了する。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstreams } from './fake-upstreams.mjs';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('playwright が無いので UI 確認はスキップします（npm i -D playwright で有効化）。');
  process.exit(0);
}
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = await mkdtemp(join(tmpdir(), 'ytd-shots-'));

const fake = await startFakeUpstreams();
const cacheDir = await mkdtemp(join(tmpdir(), 'ytd-ui-'));
const port = await new Promise((resolve) => {
  const srv = createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, PORT: String(port),
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    TRANSCRIPT_PROVIDER: 'supadata', SUPADATA_API_KEY: 'test-key',
    SUPADATA_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
    ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.port}`,
    CACHE_DIR: cacheDir,
    SUMMARY_PROVIDER: 'anthropic',
    CLAUDE_CLI_PATH: join(ROOT, 'test/fake-claude-cli.sh'),
  },
});
child.stderr.on('data', d => process.stderr.write(`[srv] ${d}`));
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
  await new Promise(r => setTimeout(r, 150));
}

const browser = await chromium.launch();
const results = [];
const check = (name, ok, extra = '') => { results.push([ok, name, extra]); };

/** done イベントで #usage が埋まるので、それを完了の合図にする */
async function waitDone(page) {
  await page.waitForSelector('#result:not([hidden])', { timeout: 25000 });
  await page.waitForFunction(
    () => (document.getElementById('usage')?.textContent ?? '').length > 0,
    null, { timeout: 30000 },
  );
}

for (const theme of ['light', 'dark']) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 1100 },
    deviceScaleFactor: 2,
    colorScheme: theme,
    locale: 'ja-JP',
  });
  const page = await ctx.newPage();
  const errors = [];
  // 自分で abort した youtube/ytimg の読み込み失敗は除く
  const ignorable = (t) => /ERR_FAILED|ERR_BLOCKED|net::ERR_ABORTED/.test(t);
  page.on('console', m => { if (m.type() === 'error' && !ignorable(m.text())) errors.push(m.text()); });
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));

  // 外部(YouTube)は遮断して、API未読込みの代替経路を確認する
  await page.route('**://*.youtube.com/**', r => r.abort());
  await page.route('**://*.ytimg.com/**', r => r.abort());

  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.fill('#url', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await page.click('#go');

  await waitDone(page);

  if (theme === 'light') {
    // ── 内容の確認 ──
    check('h2 見出しが描画される', (await page.locator('#summary h2').count()) >= 5,
      `${await page.locator('#summary h2').count()} 個`);
    check('箇条書きが描画される', (await page.locator('#summary li').count()) >= 10,
      `${await page.locator('#summary li').count()} 項目`);
    check('**太字** が strong になる', (await page.locator('#summary strong').count()) >= 1);
    check('`code` が code になる', (await page.locator('#summary code').count()) >= 1);
    const seeks = await page.locator('#summary .seek').count();
    check('要約内の [m:ss] がボタン化', seeks >= 5, `${seeks} 個`);
    check('生のMarkdown記号が残っていない',
      !(await page.locator('#summary').innerText()).includes('##'));

    // ── 要約エンジンの選択と費用表示 ──
    check('エンジン選択に無料の選択肢がある',
      (await page.locator('#engine option[value="claude-code"]').count()) === 1
      && (await page.locator('#engine option[value="none"]').count()) === 1);
    check('使えないエンジンは選べない',
      await page.locator('#engine option[value="ollama"]').isDisabled());
    check('有料エンジン選択時は課金の注意が出る',
      (await page.locator('#engineNote').innerText()).includes('従量課金'),
      await page.locator('#engineNote').innerText());

    check('完了後に進捗パネルが消える',
      await page.locator('#progress').isHidden());
    check('タイトル表示', (await page.locator('#title').innerText()).length > 0,
      await page.locator('#title').innerText());
    check('取得元チップ', (await page.locator('#sourceChip').innerText()).includes('字幕'),
      await page.locator('#sourceChip').innerText());
    const usage = await page.locator('#usage').innerText();
    check('使用量とコストの表示', /トークン/.test(usage) && /\$/.test(usage), usage);

    // ── 文字起こしタブ ──
    await page.click('.tab[data-tab="transcript"]');
    await page.waitForSelector('#panel-transcript:not([hidden])');
    const rows = await page.locator('#transcript li').count();
    check('文字起こしの行数', rows === fake.segments.length, `${rows} 行 / 期待 ${fake.segments.length}`);
    check('各行に時刻ボタン', (await page.locator('#transcript .seek').count()) === rows);

    // ── 検索 ──
    await page.fill('#find', 'キャッシュ');
    await page.waitForTimeout(200);
    const visible = await page.locator('#transcript li:not([hidden])').count();
    const marks = await page.locator('#transcript mark').count();
    check('検索で行が絞られる', visible > 0 && visible < rows, `${visible}/${rows} 行`);
    check('一致部分がハイライトされる', marks > 0, `${marks} 箇所`);
    check('件数が出る', /件/.test(await page.locator('#findCount').innerText()),
      await page.locator('#findCount').innerText());
    await page.fill('#find', '');
    await page.waitForTimeout(150);
    check('検索解除で全行戻る',
      (await page.locator('#transcript li:not([hidden])').count()) === rows);

    // ── 時刻クリック（YouTube遮断中なので新規タブ経路） ──
    const opened = await page.evaluate(() => new Promise((resolve) => {
      const orig = window.open;
      window.open = (u) => { window.open = orig; resolve(u); return null; };
      document.querySelector('#transcript .seek[data-t="13"]').click();
      setTimeout(() => resolve(null), 800);
    }));
    check('時刻クリックで該当秒へ', opened === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=13s',
      String(opened));

    check('YouTube不通でも素の埋め込みに切替', (await page.locator('.player-frame iframe').count()) === 1);

    // ── 設定ダイアログ ──
    await page.click('#setupLink');
    await page.waitForTimeout(400);
    const dlg = await page.locator('#setupBody').innerText();
    check('設定ダイアログが中身を出す', dlg.includes('supadata'), dlg.split('\n')[0]);
    await page.keyboard.press('Escape');

    // ── ダウンロード ──
    await page.click('.tab[data-tab="summary"]');
    const dl = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }).catch(() => null),
      page.click('#download'),
    ]).then(r => r[0]);
    if (dl) {
      const p = join(OUT, 'digest-download.md');
      await dl.saveAs(p);
      const { readFile } = await import('node:fs/promises');
      const md = await readFile(p, 'utf8');
      check('.md に要約と全文が入る',
        md.includes('## 要点') && md.includes('## 文字起こし（全文）') && md.includes('[0:13]'),
        `${md.length} bytes, 名前=${dl.suggestedFilename()}`);
    } else {
      check('.md ダウンロード', false, 'download イベントが来ない');
    }

    // ── 履歴・リロード復帰 ──
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitDone(page);
    check('リロードでURLハッシュから復帰', (await page.locator('#summary h2').count()) >= 5);
    check('キャッシュ表示バッジ', !(await page.locator('#cachedChip').isHidden()));
    check('履歴が出る', (await page.locator('#history li').count()) >= 1,
      `${await page.locator('#history li').count()} 件`);

    // ── 無料パス: 要約なし ──
    await page.selectOption('#engine', 'none');
    check('「要約しない」で費用ゼロと表示',
      (await page.locator('#engineNote').innerText()).includes('$0'),
      await page.locator('#engineNote').innerText());
    await page.fill('#url', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await page.click('#refresh');
    await waitDone(page);
    check('要約なしで文字起こしだけ返る',
      (await page.locator('#usage').innerText()).includes('要約なし')
      && (await page.locator('#summary').innerText()).trim() === '',
      await page.locator('#usage').innerText());

    // ── 無料パス: claude-code ──
    await page.selectOption('#engine', 'claude-code');
    await page.click('#refresh');
    await waitDone(page);
    check('claude-code で要約でき、費用 $0 と出る',
      (await page.locator('#summary').innerText()).includes('偽CLIが返した要約です')
      && (await page.locator('#usage').innerText()).includes('費用 $0'),
      await page.locator('#usage').innerText());

    // ── 既存のClaudeに貼る用のコピー ──
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.click('[data-copy="prompt"]');
    await page.waitForTimeout(300);
    const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    check('プロンプト付きコピーに指示と全文が入る',
      clip.includes('次の見出しで日本語にまとめて') && clip.includes('[0:13]'),
      `${clip.length} 文字`);

    await page.selectOption('#engine', 'auto');

    // ── エラー表示 ──
    fake.setScenario('no-captions');
    await page.fill('#url', 'https://youtu.be/zzzzzzzzzzz');
    await page.click('#refresh');
    await page.waitForSelector('#error:not([hidden])', { timeout: 20000 });
    const emsg = await page.locator('#errorMsg').innerText();
    check('エラーが日本語で画面に出る', emsg.includes('字幕'), emsg);
    fake.setScenario('ok');
    await page.screenshot({ path: join(OUT, 'ui-error.png') });

    // 正常状態に戻してスクショ
    await page.goto('about:blank');
    await page.goto(`${base}#dQw4w9WgXcQ`, { waitUntil: 'domcontentloaded' });
    await waitDone(page);
  }

  await page.screenshot({ path: join(OUT, `ui-${theme}.png`), fullPage: true });
  await page.click('.tab[data-tab="transcript"]');
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(OUT, `ui-${theme}-transcript.png`) });

  check(`console エラーなし (${theme})`, errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

await browser.close();
child.kill('SIGKILL');
fake.server.close();
await rm(cacheDir, { recursive: true, force: true }).catch(() => {});

console.log('\n── UI 確認 ──');
let bad = 0;
for (const [ok, name, extra] of results) {
  if (!ok) bad++;
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `  [${extra}]` : ''}`);
}
console.log(`\n${results.length - bad}/${results.length} 件 OK`);
console.log(`スクリーンショット: ${OUT}`);
process.exit(bad ? 1 : 0);
