#!/usr/bin/env bash
# Build every MSN AI-SDLC image on this host from ~/apps/msn-aisdlc/src (tag = git revision).
set -euo pipefail
cd ~/apps/msn-aisdlc/src
REV=$(cat REVISION)
export DOCKER_BUILDKIT=1
for svc in guard harness-runner orchestrator platform tool-gateway model-gateway ai console preview-runner; do
  echo "=== $(date +%T) building $svc"
  docker build -q -f deploy/docker/$svc.Dockerfile --build-arg REVISION=$REV -t msn-aisdlc/$svc:$REV -t msn-aisdlc/$svc:current .
done
echo "=== $(date +%T) import smoke test (Python images)"
smoke() { img=$1; shift; docker run --rm -v "$PWD/deploy/vps/smoke_imports.py:/tmp/smoke.py:ro" --entrypoint python "msn-aisdlc/$img:$REV" /tmp/smoke.py "$@"; }
smoke model-gateway msn_model_gateway orjson litellm.router msn.guard.v1.guard_pb2_grpc
smoke ai msn_ai orjson
echo "=== $(date +%T) sandbox images"
cid=$(docker create msn-aisdlc/harness-runner:$REV)
docker cp $cid:/opt/msn/bin/hook-shim tools/sandbox/hook-shim
docker rm $cid >/dev/null
docker build -q -f tools/sandbox/Dockerfile.agent -t msn/agent-sandbox:$REV tools/sandbox
docker build -q -f tools/sandbox/Dockerfile.egress -t msn/egress-proxy:$REV tools/sandbox
docker build -q -t msn/browser-qa:$REV services/execution-plane/harness-runner/sandbox-images/browser-qa
echo "=== $(date +%T) BUILD OK"
