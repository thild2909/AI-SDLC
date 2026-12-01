#!/usr/bin/env bash
# Generate gRPC/protobuf code from api/proto/ (single source of truth).
#  - Python → libs/python/msn-contracts   (grpc_tools.protoc, bundled protoc)
#  - Go     → libs/go/contracts       (protoc-gen-go + protoc-gen-go-grpc; Go module github.com/mindsupernova/msn-aisdlc/libs/go/contracts)
#  - TypeScript loads .proto at runtime via @grpc/proto-loader (no codegen)
#  - Rust generates in services/execution-plane/guard/build.rs (tonic-build + protox, no protoc needed)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PY="${PYTHON:-$ROOT/.venv/Scripts/python.exe}"; [ -x "$PY" ] || PY="$ROOT/.venv/bin/python"
GOBIN="$(go env GOPATH)/bin"
PROTOS=$(find api/proto -name '*.proto' | sort)

rm -rf libs/python/msn-contracts/msn libs/go/contracts/msn
mkdir -p libs/python/msn-contracts libs/go/contracts

"$PY" -m grpc_tools.protoc -Iapi/proto --python_out=libs/python/msn-contracts --pyi_out=libs/python/msn-contracts --grpc_python_out=libs/python/msn-contracts $PROTOS
# make packages importable
find libs/python/msn-contracts/msn -type d -exec sh -c 'touch "$1/__init__.py"' _ {} \;

ext=""; case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) ext=".exe";; esac
"$PY" -m grpc_tools.protoc -Iapi/proto \
  --plugin=protoc-gen-go="$GOBIN/protoc-gen-go$ext" --plugin=protoc-gen-go-grpc="$GOBIN/protoc-gen-go-grpc$ext" \
  --go_out=libs/go/contracts --go_opt=module=github.com/mindsupernova/msn-aisdlc/libs/go/contracts \
  --go-grpc_out=libs/go/contracts --go-grpc_opt=module=github.com/mindsupernova/msn-aisdlc/libs/go/contracts \
  $PROTOS
echo "generated: $(find libs/python/msn-contracts/msn libs/go/contracts/msn -name '*.py' -o -name '*.go' | wc -l) files"
