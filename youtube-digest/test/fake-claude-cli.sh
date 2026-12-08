#!/bin/sh
# テスト用の偽 `claude` コマンド。本物の CLI を呼ばずに claude-code エンジンを検証する。
if [ "$1" = "--version" ]; then echo "9.9.9 (fake)"; exit 0; fi
cat > /dev/null                      # stdin のプロンプトは読み捨てる
printf '## ひとことで\n偽CLIが返した要約です。\n\n## 要点\n- 一点目\n- 二点目\n\n## 章立て\n- [0:00] 導入 — はじめ\n- [0:13] 本編 — なか\n'
