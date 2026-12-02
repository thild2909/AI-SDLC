# syntax=docker/dockerfile:1
# MSN platform (TypeScript / NestJS: HTTP + tRPC + gRPC). Build context: repo root.
#   docker build -f deploy/docker/platform.Dockerfile -t msn-platform .
# Ports: 8080 HTTP (/healthz, /readyz, /metrics; MSN_PLATFORM_HTTP_PORT), 50071 gRPC (MSN_PLATFORM_GRPC_PORT).
# Runtime loads api/proto with @grpc/proto-loader (MSN_PROTO_DIR) and data/context-templates (found by walking up).
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION=9.15.9
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}
WORKDIR /src
# Workspace manifests first (layer cache): every workspace package.json is needed for --frozen-lockfile.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/control-plane/platform/package.json services/control-plane/platform/
COPY services/control-plane/tool-gateway/package.json services/control-plane/tool-gateway/
COPY apps/console/package.json apps/console/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@msn/platform..."
COPY services/control-plane/platform/ services/control-plane/platform/
RUN pnpm --filter @msn/platform build
# Self-contained production bundle (prod deps only). dist/ is gitignored, so copy it explicitly.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @msn/platform deploy --prod /out \
 && rm -rf /out/dist && cp -r services/control-plane/platform/dist /out/dist

FROM gcr.io/distroless/nodejs22-debian12:nonroot
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-platform" \
      org.opencontainers.image.description="MSN AI SDLC platform service (NestJS HTTP/tRPC + gRPC)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production \
    MSN_PROTO_DIR=/app/api/proto \
    MSN_VERSION=${VERSION} \
    MSN_REVISION=${REVISION}
WORKDIR /app
COPY --from=build /out/ /app/
COPY api/proto/ /app/api/proto/
COPY data/context-templates/ /app/data/context-templates/
USER 65532:65532
EXPOSE 8080 50071
# distroless/nodejs ENTRYPOINT is `node`
CMD ["dist/main.js"]
