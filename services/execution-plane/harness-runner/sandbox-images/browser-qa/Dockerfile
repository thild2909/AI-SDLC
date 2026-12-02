# MSN browser-qa sandbox image (profile `browser-qa`, docs/11 §14.5): Node + Playwright Chromium + axe-core and the
# runner script the harness executes as `node /opt/msn/browser-qa/runner.mjs` (job JSON on stdin, one result line on
# stdout). Same conventions as tools/sandbox/Dockerfile.agent: runs as uid 10001 with a read-only root fs; HOME and /tmp
# are tmpfs/emptyDir (harness), network only through the egress proxy (HTTP(S)_PROXY set by the harness, passed to
# Chromium by the runner). The playwright npm version MUST equal the base image tag (bundled browser build).
#
# Build (from this directory) and pin by digest:
#   docker build -t registry.msn.internal/browser-qa:1.56.1 .
#   MSN_HARNESS_IMAGE_BROWSER_QA=registry.msn.internal/browser-qa@sha256:<digest>
ARG PLAYWRIGHT_VERSION=1.56.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NODE_ENV=production
# certutil (libnss3-tools): the runner imports the egress proxy's TLS interception CA into Chromium's NSS db at start
RUN apt-get update \
 && apt-get install -y --no-install-recommends libnss3-tools \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/msn/browser-qa
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && node -e "const v=require('playwright/package.json').version; if (v!==process.env.PLAYWRIGHT_VERSION) { console.error('playwright '+v+' != image '+process.env.PLAYWRIGHT_VERSION); process.exit(1) }"
COPY runner.mjs ./
RUN chmod -R a+rX /opt/msn/browser-qa /ms-playwright && chmod 0444 runner.mjs \
 && mkdir -p /home/agent /workspace && chown 10001:10001 /home/agent /workspace
ENV HOME=/home/agent
USER 10001:10001
WORKDIR /workspace
