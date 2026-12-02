# syntax=docker/dockerfile:1
# MSN orchestrator (Go, Temporal worker + gRPC OrchestratorService). Build context: repo root.
#   docker build -f deploy/docker/orchestrator.Dockerfile -t msn-orchestrator .
# Ports: 50101 gRPC (MSN_ORCHESTRATOR_PORT), 9464 health + Prometheus (MSN_ORCHESTRATOR_METRICS_PORT).
# Note: `local-process` / exec deploy targets need their binaries (helm, kubectl, ...) on PATH; this distroless image
# ships none, so those targets report "not configured" here — run them from a dedicated worker image if needed.
ARG GO_VERSION=1.27.4

FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-bookworm AS build
ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0 GOWORK=off GOFLAGS=-trimpath
WORKDIR /src
# The module uses `replace => ../../../libs/go/contracts`; keep the same relative layout.
COPY libs/go/contracts/ libs/go/contracts/
COPY services/control-plane/orchestrator/go.mod services/control-plane/orchestrator/go.sum services/control-plane/orchestrator/
WORKDIR /src/services/control-plane/orchestrator
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/control-plane/orchestrator/ ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -ldflags="-s -w" -o /out/orchestrator ./cmd/orchestrator

FROM gcr.io/distroless/static-debian12:nonroot
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-orchestrator" \
      org.opencontainers.image.description="MSN AI SDLC orchestrator (Temporal worker + OrchestratorService gRPC)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
COPY --from=build /out/orchestrator /usr/local/bin/orchestrator
USER 65532:65532
EXPOSE 50101 9464
ENTRYPOINT ["/usr/local/bin/orchestrator"]
CMD ["all"]
