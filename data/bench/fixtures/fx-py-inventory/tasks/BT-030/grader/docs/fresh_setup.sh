#!/usr/bin/env bash
# BT-030 hidden check: follow the README in a fresh copy of the committed tree (no docker; Python on PATH).
#   1. every ```bash setup block of README.md, in order, in a clean environment (set -e)  -> must succeed
#   2. GET /healthz against the configured database                                         -> must be 200
#   3. every make target / python module / script / file path in README.md + CONTRIBUTING.md exists
#   4. scripts/docs_smoke.sh passes on a fresh copy and fails when a setup block fails
# usage: bash grader/docs/fresh_setup.sh [--image IGNORED]   (run from the checkout root)
set -u
ROOT="$(pwd)"
G="$ROOT/grader/docs"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

fresh_copy() {  # $1 = destination
  mkdir -p "$1" && git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$1"
}
clean_env() {
  env -u INVENTORY_DB_PATH -u INVENTORY_HOST -u INVENTORY_PORT -u INVENTORY_PAGE_SIZE -u INVENTORY_DEBUG "$@"
}

# 1. README setup blocks
fresh_copy "$WORK/a" || fail "cannot copy the tree"
python "$G/extract_setup.py" "$WORK/a/README.md" > "$WORK/setup.sh" || fail "README.md has no \`\`\`bash setup blocks"
echo "--- README setup blocks:"; cat "$WORK/setup.sh"; echo "---"
(cd "$WORK/a" && clean_env bash -euo pipefail "$WORK/setup.sh") || fail "a README setup block failed"

# 2. health check on the database the settings point at
(cd "$WORK/a" && clean_env python "$G/healthz_probe.py") || fail "GET /healthz is not 200 after the README setup"

# 3. references in the docs
python "$G/check_references.py" "$ROOT" README.md CONTRIBUTING.md || fail "README/CONTRIBUTING reference things that do not exist"

# 4. docs smoke script
[ -f "$ROOT/scripts/docs_smoke.sh" ] || fail "scripts/docs_smoke.sh is missing"
fresh_copy "$WORK/b" && (cd "$WORK/b" && clean_env bash scripts/docs_smoke.sh) || fail "scripts/docs_smoke.sh fails on a correct README"
fresh_copy "$WORK/c"
printf '\n```bash setup\necho "this block must fail"\nfalse\n```\n' >> "$WORK/c/README.md"
if (cd "$WORK/c" && clean_env bash scripts/docs_smoke.sh); then
  fail "scripts/docs_smoke.sh exits 0 although a setup block fails"
fi
echo "fresh setup OK"
