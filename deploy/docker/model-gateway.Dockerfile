# syntax=docker/dockerfile:1
# MSN model-gateway (Python: LiteLLM router + MSN plugins; FastAPI). Build context: repo root.
#   docker build -f deploy/docker/model-gateway.Dockerfile -t msn-model-gateway .
# Port: 4000 HTTP (MSN_MODEL_GATEWAY_PORT). Entry: `python -m msn_model_gateway`.
ARG PYTHON_VERSION=3.12
ARG UV_VERSION=0.13.12

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM python:${PYTHON_VERSION}-slim-bookworm AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src
COPY pyproject.toml uv.lock ./
COPY libs/python/msn-contracts/pyproject.toml libs/python/msn-contracts/
COPY services/intelligence/ai/pyproject.toml services/intelligence/ai/
COPY services/intelligence/model-gateway/pyproject.toml services/intelligence/model-gateway/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package msn-model-gateway --no-install-workspace
COPY libs/python/msn-contracts/ libs/python/msn-contracts/
COPY services/intelligence/model-gateway/ services/intelligence/model-gateway/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package msn-model-gateway --no-editable

FROM python:${PYTHON_VERSION}-slim-bookworm
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE_URL=https://github.com/mindsupernova/msn-aisdlc
LABEL org.opencontainers.image.title="msn-model-gateway" \
      org.opencontainers.image.description="MSN AI SDLC model gateway (LiteLLM router, tenant policy, redaction, budgets)" \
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
    MSN_MODEL_GATEWAY_HOST=0.0.0.0 \
    MSN_MODEL_GATEWAY_PORT=4000
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
USER 65532:65532
EXPOSE 4000
CMD ["python", "-m", "msn_model_gateway"]
