#!/usr/bin/env bash
# Generate gRPC/protobuf code from proto/ (single source of truth).
#  - Python → gen/python   (grpc_tools.protoc, bundled protoc)
#  - Go     → gen/go       (protoc-gen-go + protoc-gen-go-grpc; Go module github.com/mindsupernova/msn-aisdlc/gen/go)
#  - TypeScript loads .proto at runtime via @grpc/proto-loader (no codegen)
#  - Rust generates in services/guard/build.rs (tonic-build + protox, no protoc needed)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PY="${PYTHON:-$ROOT/.venv/Scripts/python.exe}"; [ -x "$PY" ] || PY="$ROOT/.venv/bin/python"
GOBIN="$(go env GOPATH)/bin"
PROTOS=$(find proto -name '*.proto' | sort)

rm -rf gen/python/msn gen/go/msn
mkdir -p gen/python gen/go

"$PY" -m grpc_tools.protoc -Iproto --python_out=gen/python --pyi_out=gen/python --grpc_python_out=gen/python $PROTOS
# make packages importable
find gen/python/msn -type d -exec sh -c 'touch "$1/__init__.py"' _ {} \;

ext=""; case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) ext=".exe";; esac
"$PY" -m grpc_tools.protoc -Iproto \
  --plugin=protoc-gen-go="$GOBIN/protoc-gen-go$ext" --plugin=protoc-gen-go-grpc="$GOBIN/protoc-gen-go-grpc$ext" \
  --go_out=gen/go --go_opt=module=github.com/mindsupernova/msn-aisdlc/gen/go \
  --go-grpc_out=gen/go --go-grpc_opt=module=github.com/mindsupernova/msn-aisdlc/gen/go \
  $PROTOS
echo "generated: $(find gen -name '*.py' -o -name '*.go' | wc -l) files"
