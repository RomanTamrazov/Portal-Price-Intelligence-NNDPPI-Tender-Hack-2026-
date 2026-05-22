#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR/handoff/parser-ml-share}"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

copy_file() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$OUT_DIR/$dst")"
  cp "$ROOT_DIR/$src" "$OUT_DIR/$dst"
}

copy_dir() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$OUT_DIR/$dst")"
  cp -R "$ROOT_DIR/$src" "$OUT_DIR/$dst"
}

# Core docs
copy_file "README.md" "README.md"
copy_file "docs/architecture.md" "docs/architecture.md"
copy_file "docs/parser-ml-handoff/README.md" "docs/parser-ml-handoff/README.md"

# Current production parser/runtime
copy_file "cloudflare/telegram-miniapp/package.json" "cloudflare/telegram-miniapp/package.json"
copy_file "cloudflare/telegram-miniapp/wrangler.toml" "cloudflare/telegram-miniapp/wrangler.toml"
copy_file "cloudflare/telegram-miniapp/.dev.vars.example" "cloudflare/telegram-miniapp/.dev.vars.example"
copy_dir "cloudflare/telegram-miniapp/migrations" "cloudflare/telegram-miniapp/migrations"
copy_file "cloudflare/telegram-miniapp/src/index.js" "cloudflare/telegram-miniapp/src/index.js"
copy_dir "cloudflare/telegram-miniapp/src/lib" "cloudflare/telegram-miniapp/src/lib"

# Optional UI consumer context (small, useful to understand result shape)
copy_file "cloudflare/telegram-miniapp/public/static/miniapp/app.js" "cloudflare/telegram-miniapp/public/static/miniapp/app.js"

# Legacy Python reference
copy_file "pyproject.toml" "pyproject.toml"
copy_file "app/schemas.py" "app/schemas.py"
copy_file "app/core/config.py" "app/core/config.py"
copy_dir "app/connectors" "app/connectors"
mkdir -p "$OUT_DIR/app/services"
copy_file "app/services/search.py" "app/services/search.py"
copy_file "app/services/normalizer.py" "app/services/normalizer.py"
copy_file "app/services/llm.py" "app/services/llm.py"
copy_file "app/services/extractors.py" "app/services/extractors.py"

# Focused tests and fixtures
mkdir -p "$OUT_DIR/tests"
copy_file "tests/test_normalizer.py" "tests/test_normalizer.py"
copy_file "tests/test_ozon_connector.py" "tests/test_ozon_connector.py"
copy_file "tests/test_runet_connector.py" "tests/test_runet_connector.py"
copy_file "tests/test_marketplace_fallback.py" "tests/test_marketplace_fallback.py"
copy_file "tests/test_wildberries_connector.py" "tests/test_wildberries_connector.py"
copy_dir "tests/fixtures" "tests/fixtures"

cat <<EOF
Parser/ML handoff prepared at:
  $OUT_DIR

You can archive it with:
  cd "$(dirname "$OUT_DIR")" && zip -r "$(basename "$OUT_DIR").zip" "$(basename "$OUT_DIR")"
EOF

find "$OUT_DIR" -depth \( -name "__pycache__" -o -name "*.pyc" -o -name ".DS_Store" \) -exec rm -rf {} +
