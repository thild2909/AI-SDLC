# syntax=docker/dockerfile:1
# MSN harness-runner (Go, HarnessService gRPC + hook endpoint). Build context: repo root.
#   docker build -f deploy/docker/harness-runner.Dockerfile -t msn-harness-runner .
# Ports: 50061 gRPC (MSN_HARNESS_PORT), 9464 health + metrics (MSN_HARNESS_METRICS_PORT), 8461 hooks (MSN_HARNESS_HOOK_PORT).
# Runtime is debian-slim (not distroless) because the runner shells out to `git` (scm / publish / bundle).
# The Docker sandbox driver talks to the daemon over DOCKER_HOST / a mounted socket; grant access at deploy time
# (supplemental group), never by running as root. `hook-shim` is shipped at /opt/msn/bin/hook-shim so sandbox images can
# `COPY --from=<this image> /opt/msn/bin/hook-shim /opt/msn/bin/hook-shim`.
ARG GO_VERSION=1.27.4

FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-bookworm AS build
ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0 GOWORK=off GOFLAGS=-trimpath
WORKDIR /src
COPY libs/go/contracts/ libs/go/contracts/
COPY services/execution-plane/harness-runner/go.mod services/execution-plane/harness-runner/go.sum services/execution-plane/harness-runner/
WORKDIR /src/services/execution-plane/harness-runner
# Separate layer: the module graph is large (k8s.io/client-go etc.), so it is cached independently of source edits.
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/execution-plane/harness-runner/ ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -ldflags="-s -w" -o /out/harness-runner ./cmd/harness-runner \
 && GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -ldflags="-s -w" -o /out/hook-shim ./cmd/hook-shim

FROM debian:bookworm-slim
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-harness-runner" \
      org.opencontainers.image.description="MSN AI SDLC harness-runner (sandboxed agent execution, HarnessService gRPC)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 65532 nonroot \
 && useradd --uid 65532 --gid 65532 --home-dir /home/nonroot --create-home --shell /usr/sbin/nologin nonroot
COPY --from=build /out/harness-runner /usr/local/bin/harness-runner
COPY --from=build /out/hook-shim /opt/msn/bin/hook-shim
# Role definitions (role → output_schema): completion claims are checked against the role's schema and the design /
# report artifacts (ui-spec, data model, interface contract, threat model, test plan, …) are captured in
# harness_completion for the SDLC deliverables and handed to the dependent builders. Without them none of that happens.
COPY agents/roles/ /opt/msn/agents/roles/
ENV MSN_HARNESS_AGENT_ROLES_DIR=/opt/msn/agents/roles
USER 65532:65532
WORKDIR /home/nonroot
EXPOSE 50061 9464 8461
ENTRYPOINT ["/usr/local/bin/harness-runner"]
