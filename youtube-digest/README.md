# YouTube Digest

YouTube のリンクを投げると、**全文の文字起こし**と **Claude による要約**を返す Web アプリ。

- 字幕（手動・自動）から全文を取り出す
- 字幕が無い動画は**音声から文字起こし**（Whisper）
- 要約は Claude がストリーミングで書き出す（一言 / 要点 / 章立て / 用語 / 結論）
- 章立ての `[2:35]` をクリックすると**その再生位置へ飛ぶ**
- 全文検索、コピー、`.md` 保存、結果のキャッシュ

<br>

## まず知っておくこと：どこで動かすか

**YouTube はデータセンターのIPを弾きます。** Vercel などに置いた `yt-dlp` は
ほぼ確実に CAPTCHA（`Sign in to confirm you're not a bot` / HTTP 429）で止まります。
そのため取得手段を2つ用意してあり、環境に応じて自動で切り替わります。

| | ローカル実行 | デプロイ（Vercel 等） |
|---|---|---|
| 字幕の取得 | `yt-dlp`（**無料・無制限**） | 外部API（Supadata、**有料キーが必要**） |
| 字幕が無い動画 | 音声DL → Whisper API | API 側の AI 生成（`mode=auto`） |
| 必要なもの | Node 20+ / yt-dlp /（ffmpeg） | `SUPADATA_API_KEY` |
| IPで弾かれる | しない（自宅IP） | しない（API事業者が代行） |

どちらも要約には **Claude の認証**が要ります。

> **まずはローカル実行を勧めます。** 無料で、回数制限が無く、
> YouTube 側の仕様変更にも `yt-dlp -U` だけで追従できます。

<br>

## セットアップ（ローカル）

```bash
cd youtube-digest
npm install

# 字幕の取得に使う
pip install -U yt-dlp
# 字幕なし動画を音声から起こすなら（任意）
brew install ffmpeg          # Linux: apt install ffmpeg

cp .env.example .env
```

要約に使う Claude の認証は、どちらか一方で構いません。

```bash
# A) ブラウザでサインイン（APIキーを作らなくてよい。推奨）
npx -y @anthropic-ai/ant auth login

# B) APIキーを使う → .env の ANTHROPIC_API_KEY に書く
```

足りないものを確認して、起動します。

```bash
npm run doctor     # 何が揃っていて何が足りないかを一覧表示
npm start          # → http://localhost:3000
```

<br>

## セットアップ（Vercel にデプロイ）

```bash
npm i -g vercel
vercel
```

デプロイ後、Vercel のプロジェクト設定 → Environment Variables に登録します。

| 変数 | 値 |
|---|---|
| `TRANSCRIPT_PROVIDER` | `supadata` |
| `SUPADATA_API_KEY` | https://supadata.ai で取得したキー |
| `ANTHROPIC_API_KEY` | Claude の APIキー |

注意点が3つあります。

- **`SUPADATA_API_KEY` が無いと動きません。** デプロイ先では `yt-dlp` が使えないためです。
- **Hobby プランは関数の実行時間が 60 秒で切れます。** 長い動画は途中で止まります。
  `vercel.json` は 300 秒を指定してありますが、これが効くのは Pro 以上です。
- **Whisper フォールバックはデプロイ先では動きません。** 音声のダウンロードに
  `yt-dlp` が要るためです。代わりに Supadata の `mode=auto`（AI生成）が肩代わりします。

<br>

## 設定（.env）

| 変数 | 既定 | 説明 |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | 要約用。`ant auth login` 済みなら不要 |
| `TRANSCRIPT_PROVIDER` | `auto` | `auto` / `ytdlp` / `supadata` |
| `SUPADATA_API_KEY` | — | `supadata` を使うときだけ必要 |
| `ENABLE_WHISPER` | `1` | 字幕なし動画を音声から起こす |
| `OPENAI_API_KEY` | — | Whisper 用 |
| `WHISPER_MODEL` | `whisper-1` | **タイムスタンプが付くのは `whisper-1` だけ** |
| `SUBTITLE_LANGS` | `ja,ja-JP,en,en-US` | 字幕の優先言語（先頭から探す） |
| `CLAUDE_MODEL` | `claude-opus-5-5` | 要約モデル |
| `CLAUDE_EFFORT` | `medium` | `low`〜`max`。上げると丁寧だが高くなる |
| `MAX_TRANSCRIPT_CHARS` | `800000` | これを超えたら**切り捨てずに中断**する |
| `CACHE` / `CACHE_DIR` / `CACHE_TTL_HOURS` | `1` / `.cache` / `720` | 結果の保存 |
| `YTDLP_COOKIES_FROM_BROWSER` | — | `chrome` 等。ボット判定された時に効く |
| `PORT` | `3000` | |

<br>

## よくあるつまずき

**`Sign in to confirm you're not a bot` と言われる**
ブラウザの Cookie を使わせると通ります。`.env` に次を足してください。

```
YTDLP_COOKIES_FROM_BROWSER=chrome
```

**急に字幕が取れなくなった**
YouTube 側の変更です。`pip install -U yt-dlp` で更新してください。

**要約が途中で止まる（デプロイ時）**
関数の実行時間上限です。Vercel なら Pro 以上にするか、ローカル実行にしてください。

**費用の目安**
10分の動画1本で、Claude の要約が **$0.02〜0.06 程度**。
画面右上に実際のトークン数と概算コストが出ます。
字幕が無く Whisper を使う場合は、10分あたり **+$0.06** 程度かかります。

<br>

## 構成

```
server.js            ローカル用サーバ（静的配信 + /api）
api/                 Vercel の関数（同じハンドラを呼ぶだけ）
lib/
  handler.js         SSE で 進捗 → メタ情報 → 文字起こし → 要約 を流す
  transcript.js      プロバイダの選択と、字幕なし時の切り替え
  providers/
    ytdlp.js         ローカル：字幕と音声の取得
    supadata.js      デプロイ：外部APIから字幕
    whisper.js       音声 → 文字起こし（25MB超は ffmpeg で分割）
  summarize.js       Claude で要約（ストリーミング）
  subtitles.js       json3 / vtt / srv1 / srv3 のパーサ
  youtube.js         URL解釈・整形（外部通信なし）
  oembed.js          タイトル等の補完（公開API・キー不要）
  cache.js           結果の保存
public/              画面（依存ライブラリなし）
test/                npm test で通し試験
```

### テスト

```bash
npm test          # 18件。偽の上流APIを立て、本物のコードを通して検証する
npm run test:ui   # 任意。ブラウザで画面を操作して確認（要 playwright）
```

`npm test` は YouTube にも Anthropic にも接続しません。
ローカルに偽のAPIを立て、プロバイダ・要約・ハンドラ・キャッシュは本物を通します。

<br>

## 仕組み

```
URL → 動画ID
      ↓
   字幕を探す ── 見つかった ──→ 整形（重複行を畳む・実体参照を戻す）
      │                              ↓
   見つからない                  [m:ss] を挟んだ全文
      ↓                              ↓
   音声DL → Whisper ──────────→ Claude（ストリーミング）
                                     ↓
                            ブラウザへ SSE で逐次表示
```

要約プロンプトは固定文、文字起こしは `cache_control` 付きで送っています。
同じ動画を数分以内に作り直すと、入力の読み直しが約 1/10 の費用で済みます。

<br>

## 注意

- 字幕は YouTube から取得し、要約は Claude が生成します。**自動字幕は誤変換を含みます。**
- 要約は原文の代わりにはなりません。重要な判断の前には動画本体を確認してください。
- 取得した内容の利用は、各動画の権利者の条件と YouTube の利用規約に従ってください。
