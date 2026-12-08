# YouTube Digest

YouTube のリンクを投げると、**全文の文字起こし**と**要約**を返す Web アプリ。

**既定の構成なら費用はかかりません。**

- 字幕（手動・自動）から全文を取り出す — `yt-dlp` なので無料・無制限
- 要約は手元の `claude` コマンド（Claude Code）に投げる — **既存の契約で動くので追加課金なし**
- 章立ての `[2:35]` をクリックすると**その再生位置へ飛ぶ**
- 全文検索、コピー、`.md` 保存、結果のキャッシュ

課金が発生するのは、自分で有料のエンジンを選んだときだけです。
画面にも `doctor` にも、どれが無料でどれが課金かを常に表示します。

<br>

## 費用

| やること | 既定 | 費用 |
|---|---|---|
| 字幕の取得（ローカル・`yt-dlp`） | ● | **$0** |
| 要約（`claude` コマンド＝Claude Code） | ● | **$0**（既存の契約の範囲） |
| 要約（Ollama・ローカルLLM） | | **$0** |
| 要約しない（文字起こしのみ） | | **$0** |
| 要約（Anthropic API・Opus 5.5） | | 10分の動画で約 $0.05〜0.10 |
| 要約（Anthropic API・Haiku 5.5） | | 10分の動画で約 $0.002 |
| 字幕なし動画の音声起こし（Whisper） | 既定で**無効** | 10分あたり約 $0.06 |
| 字幕の取得（デプロイ時の外部API） | | 事業者の料金 |

要約エンジンは画面のプルダウンでも、`.env` の `SUMMARY_PROVIDER` でも切り替えられます。

```
SUMMARY_PROVIDER=auto          # 無料の手段から順に試す（既定）
SUMMARY_PROVIDER=claude-code   # 手元の claude コマンド。追加課金なし
SUMMARY_PROVIDER=ollama        # ローカルLLM。完全無料
SUMMARY_PROVIDER=none          # 要約しない。文字起こしだけ
SUMMARY_PROVIDER=anthropic     # Anthropic API。品質は最上だが従量課金
```

`auto` は **claude-code → ollama → anthropic** の順に探すので、
放っておいて勝手に課金されることはありません。
どれも無い場合は要約せず、文字起こしだけ返します。

**APIキーを一切使いたくない場合**は、要約を `none` にして
「要約プロンプト付きでコピー」ボタンを押し、自分の claude.ai に貼ってください。

<br>

## 誰のアカウントで要約するか

`claude-code` エンジンは、既定ではそのマシンで `claude` にログイン済みのアカウントで動きます。
これは切り替えられますし、**人に共有して相手自身の契約で使わせる**こともできます。

### 別のアカウントで動かす

Claude Code は設定ディレクトリごとにログインを分けます
（macOS の Keychain エントリもディレクトリに紐付きます）。

```bash
# 1) 専用のディレクトリを作ってログインしておく
CLAUDE_CONFIG_DIR=~/.claude-digest claude /login

# 2) .env でそれを指す
CLAUDE_CONFIG_DIR=~/.claude-digest
```

対話ログインを避けたい（常駐サーバなど）なら、1年有効のトークンを使います。

```bash
claude setup-token          # → .env の CLAUDE_CODE_OAUTH_TOKEN に入れる
```

### 共有した相手に、相手の契約で使ってもらう

`.env` に次を書くと、画面にトークン入力欄が出ます。

```
USER_TOKENS=required        # off（既定） / optional / required
```

相手は手元で `claude setup-token` を実行し、出てきたトークンを貼るだけです。
要約は**その人のアカウントで実行され、その人の利用量として数えられます**。
サーバ所有者には課金も利用量も寄りません。

| | 動き |
|---|---|
| `off`（既定） | トークンは受け付けない。要約は常にサーバのアカウント |
| `optional` | 渡されればその人の契約で、無ければサーバのアカウント |
| `required` | 必ず各自のトークン。無ければ**文字起こしだけ**返して要約は断る |

実装上の扱い:

- トークンは**サーバに保存しません**。子プロセスの環境変数として渡すだけで、
  ログにもキャッシュにも応答にも残しません（テストで検証しています）。
- トークンを使うときは、サーバ側の `ANTHROPIC_API_KEY` などを**環境から取り除いてから**
  渡します。Claude Code はそちらを優先してしまうためです。
- 保存先は相手のブラウザの `localStorage` だけで、「消去」ボタンで消せます。

> **注意（重要）**
> トークンは Claude Code のログインと同等の資格情報です。他人のサーバに貼る行為は、
> 相手を信用する前提になります。身内以外に公開するなら **HTTPS 必須**で、
> そもそも各自が自分の手元でこのアプリを動かすほうが安全です（`git clone` → `npm start` だけ）。
>
> 逆に、**自分ひとりの契約を大勢に使わせる**（`USER_TOKENS=off` のまま URL を配る）のは、
> 個人向けプランを複数人で共有することになるので避けてください。
> 共有するなら `required` にして各自の契約を使わせるのが筋です。

### トークンを一切やり取りしたくない場合

「要約プロンプト付きでコピー」ボタンを使ってください。
文字起こしと指示文がまとめてコピーされるので、各自が自分の claude.ai に貼るだけです。
資格情報はどこにも渡りません。

<br>

## まず知っておくこと：どこで動かすか

**YouTube はデータセンターのIPを弾きます。** Vercel などに置いた `yt-dlp` は
ほぼ確実に CAPTCHA（`Sign in to confirm you're not a bot` / HTTP 429）で止まります。
そのため取得手段を2つ用意してあり、環境に応じて自動で切り替わります。

| | ローカル実行 | デプロイ（Vercel 等） |
|---|---|---|
| 字幕の取得 | `yt-dlp`（**無料・無制限**） | 外部API（Supadata、**有料キーが必要**） |
| 字幕が無い動画 | 音声DL → Whisper（任意・有料） | API 側の AI 生成（`mode=auto`） |
| 必要なもの | Node 20+ / yt-dlp | `SUPADATA_API_KEY` |
| IPで弾かれる | しない（自宅IP） | しない（API事業者が代行） |

> **ローカル実行なら完全に無料です。** 回数制限も無く、
> YouTube 側の仕様変更にも `yt-dlp -U` だけで追従できます。
> デプロイする場合だけ、字幕取得APIの料金がかかります。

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

要約は、`claude` コマンドが入っていれば**それだけで動きます**（追加の設定もキーも不要）。
入っていない場合の選択肢は次のとおりです。

```bash
# A) Claude Code を使う（推奨・追加課金なし）
#    すでに claude コマンドがあるなら何もしなくてよい

# B) ローカルLLMを使う（完全無料・オフライン）
ollama serve &
ollama pull qwen2.5:7b

# C) 要約しない（文字起こしだけ欲しい場合）
#    .env に SUMMARY_PROVIDER=none

# D) Anthropic API を使う（★従量課金）
#    .env に SUMMARY_PROVIDER=anthropic と ANTHROPIC_API_KEY
```

足りないものと**かかる費用**を確認して、起動します。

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
| `SUMMARY_PROVIDER` | `auto` | `auto` / `claude-code` / `ollama` / `anthropic` / `none` |
| `CLAUDE_CLI_PATH` | `claude` | `claude-code` が使うコマンド |
| `CLAUDE_CONFIG_DIR` | — | 別アカウントのログインを使う |
| `CLAUDE_CODE_OAUTH_TOKEN` | — | `claude setup-token` の値。非対話で動かす用 |
| `USER_TOKENS` | `off` | `optional` / `required` で各自の契約を使わせる |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | |
| `OLLAMA_MODEL` | `qwen2.5:7b` | |
| `ANTHROPIC_API_KEY` | — | **`anthropic` を選んだときだけ必要（課金）** |
| `CLAUDE_MODEL` | `claude-opus-5-5` | `claude-haiku-5-5` なら約 1/40 の費用 |
| `CLAUDE_EFFORT` | `medium` | `low`〜`max`。上げると丁寧だが高くなる |
| `TRANSCRIPT_PROVIDER` | `auto` | `auto` / `ytdlp` / `supadata` |
| `SUPADATA_API_KEY` | — | `supadata` を使うときだけ必要 |
| `ENABLE_WHISPER` | `0` | **`1` にすると OpenAI に課金されます** |
| `OPENAI_API_KEY` | — | Whisper 用 |
| `WHISPER_MODEL` | `whisper-1` | **タイムスタンプが付くのは `whisper-1` だけ** |
| `SUBTITLE_LANGS` | `ja,ja-JP,en,en-US` | 字幕の優先言語（先頭から探す） |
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

**いつの間にか課金されていないか心配**
`npm run doctor` が、どのエンジンが使われるかと有料かどうかを表示します。
画面にも毎回「費用 $0」か実際の概算額が出ます。
`SUMMARY_PROVIDER=none` にすれば、課金経路は完全に塞がります。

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
  summarize.js       要約エンジンの選択（無料を優先）
  summarizers/
    prompt.js        どのエンジンでも共通の指示
    claude-code.js   手元の claude コマンド（追加課金なし）
    ollama.js        ローカルLLM（完全無料）
    anthropic.js     Anthropic API（従量課金・唯一の課金経路）
  subtitles.js       json3 / vtt / srv1 / srv3 のパーサ
  youtube.js         URL解釈・整形（外部通信なし）
  oembed.js          タイトル等の補完（公開API・キー不要）
  cache.js           結果の保存
public/              画面（依存ライブラリなし）
test/                npm test で通し試験
```

### テスト

```bash
npm test          # 30件。偽の上流APIを立て、本物のコードを通して検証する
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
   音声DL → Whisper ──────────→ 要約エンジン（無料を優先）
                                     ↓
                            ブラウザへ SSE で逐次表示
```

文字起こしはキャッシュするので、「まず要約なしで取り、後から要約だけ足す」
といった使い方をしても、字幕の取得は一度きりです。
Anthropic API を選んだ場合のみ、文字起こしに `cache_control` を付けて
作り直し時の読み直しを安くしています。

<br>

## 注意

- 字幕は YouTube から取得し、要約は Claude が生成します。**自動字幕は誤変換を含みます。**
- 要約は原文の代わりにはなりません。重要な判断の前には動画本体を確認してください。
- 取得した内容の利用は、各動画の権利者の条件と YouTube の利用規約に従ってください。
