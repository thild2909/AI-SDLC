# syntax=docker/dockerfile:1
# MSN tool-gateway (TypeScript / NestJS: ToolService gRPC + health HTTP). Build context: repo root.
#   docker build -f deploy/docker/tool-gateway.Dockerfile -t msn-tool-gateway .
# Ports: 50081 gRPC (MSN_TOOL_GATEWAY_PORT), 8081 HTTP health (MSN_TOOL_GATEWAY_HTTP_PORT).
# Runtime loads api/proto (MSN_PROTO_DIR) and its own proto/ (grpc.health) dir next to dist/.
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION=9.15.9
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/control-plane/platform/package.json services/control-plane/platform/
COPY services/control-plane/tool-gateway/package.json services/control-plane/tool-gateway/
COPY apps/console/package.json apps/console/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@msn/tool-gateway..."
COPY services/control-plane/tool-gateway/ services/control-plane/tool-gateway/
RUN pnpm --filter @msn/tool-gateway build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @msn/tool-gateway deploy --prod /out \
 && rm -rf /out/dist /out/proto \
 && cp -r services/control-plane/tool-gateway/dist /out/dist \
 && cp -r services/control-plane/tool-gateway/proto /out/proto

FROM gcr.io/distroless/nodejs22-debian12:nonroot
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-tool-gateway" \
      org.opencontainers.image.description="MSN AI SDLC tool-gateway (typed tool registry, connectors, MCP)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production \
    MSN_PROTO_DIR=/app/api/proto
WORKDIR /app
COPY --from=build /out/ /app/
COPY api/proto/ /app/api/proto/
USER 65532:65532
EXPOSE 50081 8081
CMD ["dist/main.js"]
