FROM node:24-bookworm-slim AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM python:3.12-slim-bookworm AS app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 vigia && useradd --uid 10001 --gid vigia --no-create-home vigia
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install -e .
COPY data/demo/*.geojson ./data/demo/
COPY data/models/*.json ./data/models/
COPY data/models/photo/*.json data/models/photo/*.npz ./data/models/photo/
COPY data/brand/ ./data/brand/
COPY --from=web /build/web/dist ./web/dist
COPY deploy/check_vps.py ./deploy/check_vps.py
RUN mkdir -p /var/lib/vigia && chown vigia:vigia /var/lib/vigia
USER 10001:10001
EXPOSE 8000
CMD ["sh", "-c", "python deploy/check_vps.py && exec python -m uvicorn vigia.api.app:create_app --factory --host 0.0.0.0 --port 8000 --workers 1 --proxy-headers --forwarded-allow-ips='*' --limit-concurrency 16"]
