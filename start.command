#!/bin/bash
# macOS 双击启动：自动启动代理、打开悬浮窗，并在悬浮窗退出后清理代理。
cd "$(dirname "$0")" || exit 1

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    # 非交互 shell 下尽量加载 nvm，并使用默认版本
    . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
    if command -v nvm >/dev/null 2>&1; then
      nvm use default >/dev/null 2>&1 || nvm use node >/dev/null 2>&1 || true
    fi
  fi
fi
if ! command -v node >/dev/null 2>&1; then
  # 最后兜底：取最近安装的一个 nvm 版本
  NODE_BIN="$(ls -dt "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | head -1)"
  if [ -n "$NODE_BIN" ]; then
    export PATH="$NODE_BIN:$PATH"
  fi
fi
if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node。请先安装 Node.js 18+，或在终端里确认 node 可用后再运行。"
  read -n 1 -s -r -p "按任意键退出..."
  exit 1
fi

exec node start.js
