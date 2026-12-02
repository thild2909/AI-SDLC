# syntax=docker/dockerfile:1
# MSN preview runner (TypeScript, no runtime dependencies): builds and runs change set previews in sandbox containers
# (Docker Engine API over the mounted socket) and proxies `<id>.<MSN_PREVIEW_DOMAIN>` to them. Build context: repo root.
# Ports: 8471 internal API (platform, bearer token), 8472 public proxy (nginx `*.preview.<domain>`).
# git + tar: `git archive` of the harness integration repositories / shallow fetch of public GitHub commits.
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION=9.15.9
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/control-plane/platform/package.json services/control-plane/platform/
COPY services/control-plane/tool-gateway/package.json services/control-plane/tool-gateway/
COPY services/execution-plane/preview-runner/package.json services/execution-plane/preview-runner/
COPY apps/console/package.json apps/console/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@msn/preview-runner..."
COPY services/execution-plane/preview-runner/ services/execution-plane/preview-runner/
RUN pnpm --filter @msn/preview-runner build

FROM node:${NODE_VERSION}-bookworm-slim
ARG REVISION=unknown
LABEL org.opencontainers.image.title="msn-preview-runner" org.opencontainers.image.revision="${REVISION}" org.opencontainers.image.licenses="UNLICENSED"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tar && rm -rf /var/lib/apt/lists/* \
 && git config --system safe.directory '*'
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/services/execution-plane/preview-runner/dist /app/dist
COPY services/execution-plane/preview-runner/package.json /app/package.json
# uid 10001 = harness-runner and sandbox containers (reads the integration repositories, owns preview folders)
USER 10001:10001
EXPOSE 8471 8472
CMD ["node", "dist/src/main.js"]
