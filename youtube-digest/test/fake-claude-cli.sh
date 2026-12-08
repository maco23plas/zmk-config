#!/bin/sh
# テスト用の偽 `claude` コマンド。本物の CLI を呼ばずに claude-code エンジンを検証する。
# 受け取った環境を要約行に埋め込み、どのアカウントで動くはずだったかを検査できるようにする。
if [ "$1" = "--version" ]; then echo "9.9.9 (fake)"; exit 0; fi
cat > /dev/null                      # stdin のプロンプトは読み捨てる

if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then
  TOKEN_INFO="TOKEN_TAIL:$(printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" | tail -c 4)"
else
  TOKEN_INFO="TOKEN_TAIL:none"
fi
LEAK="LEAKED_KEYS:$([ -n "$ANTHROPIC_API_KEY" ] && printf 'api_key ' ; [ -n "$ANTHROPIC_AUTH_TOKEN" ] && printf 'auth_token ' ; printf 'x')"

printf '## ひとことで\n偽CLIが返した要約です。%s %s\n\n## 要点\n- 一点目\n- 二点目\n\n## 章立て\n- [0:00] 導入 — はじめ\n- [0:13] 本編 — なか\n' "$TOKEN_INFO" "$LEAK"
