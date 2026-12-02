# syntax=docker/dockerfile:1
# MSN ai (Python: LangGraph agents, memory, context, knowledge; gRPC + FastAPI). Build context: repo root.
#   docker build -f deploy/docker/ai.Dockerfile -t msn-ai .
# Ports: 50051 gRPC (MSN_GRPC_PORT), 8090 HTTP /healthz /readyz + admin (MSN_HTTP_PORT).
# Entry: `python -m msn_ai` (msn_ai/__main__.py → server_main.main). agents/ and data/ are baked in
# (MSN_AGENTS_DIR, MSN_DATA_DIR).
ARG PYTHON_VERSION=3.12
ARG UV_VERSION=0.13.12

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM python:${PYTHON_VERSION}-slim-bookworm AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src
# uv workspace: the root lock + every member manifest are needed to resolve with --frozen.
COPY pyproject.toml uv.lock ./
COPY libs/python/msn-contracts/pyproject.toml libs/python/msn-contracts/
COPY services/intelligence/ai/pyproject.toml services/intelligence/ai/
COPY services/intelligence/model-gateway/pyproject.toml services/intelligence/model-gateway/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package msn-ai --no-install-workspace
COPY libs/python/msn-contracts/ libs/python/msn-contracts/
COPY services/intelligence/ai/ services/intelligence/ai/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package msn-ai --no-editable

FROM python:${PYTHON_VERSION}-slim-bookworm
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-ai" \
      org.opencontainers.image.description="MSN AI SDLC intelligence service (agents, memory, context, knowledge)" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="UNLICENSED"
RUN groupadd --gid 65532 nonroot \
 && useradd --uid 65532 --gid 65532 --home-dir /home/nonroot --create-home --shell /usr/sbin/nologin nonroot
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    MSN_AGENTS_DIR=/app/agents \
    MSN_DATA_DIR=/app/data
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
COPY agents/ /app/agents/
COPY data/ /app/data/
USER 65532:65532
EXPOSE 50051 8090
CMD ["python", "-m", "msn_ai"]
