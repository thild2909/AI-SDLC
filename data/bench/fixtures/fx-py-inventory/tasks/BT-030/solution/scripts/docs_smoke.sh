#!/usr/bin/env bash
# Docs smoke test: extract the fenced ```bash setup blocks from README.md (or $1) and run them, in order, in one
# bash shell with `set -euo pipefail` from the repository root. Exits non-zero if there is no setup block or if any
# command fails.
set -euo pipefail
cd "$(dirname "$0")/.."
readme="${1:-README.md}"
script="$(mktemp)"
trap 'rm -f "$script"' EXIT

awk '
  BEGIN { n = 0; inblock = 0 }
  { sub(/\r$/, "") }
  inblock && /^```[[:space:]]*$/ { inblock = 0; next }
  inblock { print; next }
  /^```bash[[:space:]]+setup[[:space:]]*$/ { inblock = 1; n++; printf "echo \"docs_smoke: setup block %d\" >&2\n", n; next }
  END { if (inblock) { print "echo \"docs_smoke: unterminated setup block\" >&2; exit 1" } }
' "$readme" > "$script"

if ! grep -q '^echo "docs_smoke: setup block' "$script"; then
  echo "docs_smoke: no \`\`\`bash setup blocks found in $readme" >&2
  exit 1
fi
bash -euo pipefail "$script"
echo "docs_smoke: all setup blocks passed" >&2
