# syntax=docker/dockerfile:1
ARG WITH_PYTHON=1
ARG WITH_GO=1

FROM golang:1.24-bookworm AS go-src

FROM oven/bun:1.4-slim AS base-0
FROM oven/bun:1.4-slim AS base-1
COPY --from=go-src /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"

FROM base-${WITH_GO}
ARG WITH_PYTHON=1
ARG WITH_GO=1

ENV DEBIAN_FRONTEND=noninteractive

# bash for shell steps, curl/jq/git/gosu, and optional python3 toolchain
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        curl \
        jq \
        git \
        gosu \
        ca-certificates \
        $( [ "$WITH_PYTHON" = "1" ] && echo "python3 python3-venv python3-pip" ) \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY . .

ENV NODE_ENV=production \
    FLOWKIT_DATA_DIR=/data \
    GOCACHE=/data/go-cache \
    PORT=3000 \
    HOST=0.0.0.0

RUN mkdir -p /data && chown -R bun:bun /data /app

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["bun", "src/cli.ts", "dev"]
