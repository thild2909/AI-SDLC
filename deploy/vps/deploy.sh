#!/usr/bin/env bash
# Forced command of the GitHub Actions deploy key (~/.ssh/authorized_keys):
#   git archive <sha> | gzip | ssh <host> deploy <sha>
# Reads the source tarball on stdin, builds every image, refreshes the pinned sandbox images and restarts the stack.
# The key can run nothing else. Only touches ~/apps/msn-aisdlc.
set -euo pipefail
APP=$HOME/apps/msn-aisdlc
cd "$APP"
read -r verb rev _ <<<"${SSH_ORIGINAL_COMMAND:-}"
if [[ "$verb" == "status" ]]; then docker compose ps --format '{{.Service}} {{.Status}}'; cat src/REVISION; exit 0; fi
[[ "$verb" == "deploy" && "$rev" =~ ^[0-9a-f]{7,40}$ ]] || { echo "usage: deploy <git-sha> (tarball on stdin) | status" >&2; exit 2; }
exec 9>"$APP/.deploy.lock"
flock -n 9 || { echo "another deploy is running" >&2; exit 3; }
LOG="$APP/deploys/$(date +%Y%m%d-%H%M%S)-${rev:0:12}.log"
mkdir -p "$APP/deploys"
exec > >(tee "$LOG") 2>&1
echo "=== $(date -Is) deploy ${rev}"

# 1. source (keep the previous tree for rollback)
rm -rf src.new && mkdir src.new
head -c 200000000 | tar xz -C src.new
[[ -f src.new/deploy/vps/compose.yaml ]] || { echo "tarball has no deploy/vps/compose.yaml" >&2; exit 4; }
echo "$rev" > src.new/REVISION
rm -rf src.prev && { [[ -d src ]] && mv src src.prev || true; } && mv src.new src

# 2. deployment files come from the repo (deploy/vps); .env (secrets) stays on the server
for f in compose.yaml build.sh model-gateway.json allowlist sdlc.mindsupernova.dev.conf preview.mindsupernova.dev.conf deploy.sh; do
  install -m 0644 "src/deploy/vps/$f" "$APP/$f"
done
chmod +x build.sh deploy.sh
sed -i "s|^REVISION=.*|REVISION=$rev|" .env
# every key the compose file needs must be in .env (a new service may add one: add it on the server first)
missing=$(grep -oE '^[A-Z_]+=' src/deploy/vps/.env.example | tr -d = | while read -r k; do grep -q "^$k=" .env || echo "$k"; done)
[[ -z "$missing" ]] || { echo "missing keys in $APP/.env: $missing" >&2; exit 7; }
# secrets that must have a value: an empty one would pass the check above and then crash platform / preview-runner on boot
empty=$(for k in PREVIEW_API_TOKEN PREVIEW_ACCESS_SECRET; do grep -qE "^$k=.+" .env || echo "$k"; done)
[[ -z "$empty" ]] || { echo "empty secrets in $APP/.env (generate them, see .env.example): $empty" >&2; exit 7; }

# 3. images
./build.sh
for img in agent-sandbox browser-qa; do
  docker tag "msn/$img:$rev" "localhost:5005/msn/$img:$rev"
  docker push -q "localhost:5005/msn/$img:$rev" >/dev/null
done
dig() { docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "localhost:5005/msn/$1:$rev" | grep '^localhost:5005' | head -1; }
A=$(dig agent-sandbox); B=$(dig browser-qa)
[[ -n "$A" && -n "$B" ]] || { echo "sandbox images have no registry digest" >&2; exit 5; }
sed -i "s|^AGENT_IMAGE=.*|AGENT_IMAGE=$A|; s|^BROWSER_QA_IMAGE=.*|BROWSER_QA_IMAGE=$B|" .env
docker tag "msn/egress-proxy:$rev" msn/egress-proxy:current

# 4. restart (migrate runs first) + health
docker compose config -q
docker compose up -d --remove-orphans
ok=0
for i in $(seq 1 36); do
  sleep 5
  bad=$(for u in platform:8080/readyz tool-gateway:8081/readyz ai:8090/healthz model-gateway:4000/readyz harness-runner:9465/readyz orchestrator:9464/readyz console:3000/api/healthz preview-runner:8471/healthz; do
    c=$(docker run --rm --network msn-aisdlc_app curlimages/curl:latest -s -m 5 -o /dev/null -w '%{http_code}' "http://$u" 2>/dev/null || true)
    [[ "$c" == 200 ]] || echo "$u=$c"; done)
  [[ -z "$bad" ]] && { ok=1; break; }
done
docker compose ps --format '{{.Service}} {{.Status}}'
[[ $ok == 1 ]] || { echo "UNHEALTHY: $bad"; docker compose logs --tail 40; exit 6; }

# 5. housekeeping: keep this and the previous revision's images (rollback), and the last 20 logs
prev=$(cat src.prev/REVISION 2>/dev/null || echo none)
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(msn-aisdlc/|msn/|localhost:5005/msn/)'   | grep -vE ":(current|${rev}|${prev})$" | xargs -r docker rmi >/dev/null 2>&1 || true
docker image prune -f >/dev/null
ls -1t deploys/*.log | tail -n +21 | xargs -r rm -f
echo "=== $(date -Is) deploy ${rev} OK"
