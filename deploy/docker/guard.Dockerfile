# syntax=docker/dockerfile:1
# MSN guard (Rust, GuardService gRPC + grpc.health.v1; no HTTP). Build context: repo root.
#   docker build -f deploy/docker/guard.Dockerfile -t msn-guard .
# Port: 50091 gRPC (MSN_GUARD_PORT). Probe with a gRPC health check (grpc.health.v1.Health/Check).
# build.rs compiles ../../../api/proto with protox (pure Rust, no protoc), so api/proto keeps its repo-relative place.

FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY api/proto/ api/proto/
COPY services/execution-plane/guard/ services/execution-plane/guard/
WORKDIR /src/services/execution-plane/guard
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/services/execution-plane/guard/target \
    cargo build --release --locked --bin msn-guard \
 && install -D -m 0755 target/release/msn-guard /out/msn-guard

FROM gcr.io/distroless/cc-debian12:nonroot
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-guard" \
      org.opencontainers.image.description="MSN AI SDLC guard (shell analysis, egress allowlist, secret scanning; GuardService gRPC)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
COPY --from=build /out/msn-guard /usr/local/bin/msn-guard
USER 65532:65532
EXPOSE 50091
ENTRYPOINT ["/usr/local/bin/msn-guard"]
