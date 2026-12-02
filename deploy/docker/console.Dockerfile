# syntax=docker/dockerfile:1
# MSN console (Next.js 15). Build context: repo root.
#   docker build -f deploy/docker/console.Dockerfile -t msn-console .
# Port: 3000 (/api/healthz, /api/readyz).
# apps/console/next.config.mjs enables `output: 'standalone'` on non-Windows builds (MSN_CONSOLE_STANDALONE, default
# on) with outputFileTracingRoot = repo root, so the server lands at .next/standalone/apps/console/server.js.
# Runtime is node slim (not distroless): @anthropic-ai/claude-agent-sdk spawns the bundled Claude Code executable.
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION=9.15.9
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1 MSN_CONSOLE_STANDALONE=1
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/control-plane/platform/package.json services/control-plane/platform/
COPY services/control-plane/tool-gateway/package.json services/control-plane/tool-gateway/
COPY apps/console/package.json apps/console/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@msn/console..."
# The console imports types from @msn/platform (source, via the package "types" condition).
COPY services/control-plane/platform/ services/control-plane/platform/
COPY apps/console/ apps/console/
RUN pnpm --filter @msn/console build
# The Workspace assistant (@anthropic-ai/claude-agent-sdk) spawns the native Claude Code binary shipped in a
# platform-specific optional package that the SDK resolves at runtime; Next's standalone file tracing cannot see it,
# so copy the one for this platform (glibc) next to the traced node_modules, where Node's resolution finds it.
RUN set -e; arch=$(node -p process.arch); \
    pkg=$(find node_modules/.pnpm -maxdepth 1 -name "@anthropic-ai+claude-agent-sdk-linux-${arch}@*" | head -1); \
    test -n "$pkg" || { echo "claude-agent-sdk-linux-${arch} not installed" >&2; exit 1; }; \
    mkdir -p apps/console/.next/standalone/node_modules/@anthropic-ai; \
    cp -rL "$pkg/node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}" apps/console/.next/standalone/node_modules/@anthropic-ai/; \
    ls -la apps/console/.next/standalone/node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}

FROM node:${NODE_VERSION}-bookworm-slim
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-console" \
      org.opencontainers.image.description="MSN AI SDLC console (Next.js)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 HOME=/tmp
WORKDIR /app
COPY --from=build --chown=65532:65532 /src/apps/console/.next/standalone/ /app/
COPY --from=build --chown=65532:65532 /src/apps/console/.next/static/ /app/apps/console/.next/static/
# console state (settings, assistant memory, audit log): owned by the runtime user so a fresh volume mounted here is writable
RUN mkdir -p /app/apps/console/.data && chown 65532:65532 /app/apps/console/.data
USER 65532:65532
EXPOSE 3000
CMD ["node", "apps/console/server.js"]
