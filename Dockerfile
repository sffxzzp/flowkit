# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# bash for shell steps, python3 for python steps, curl/jq/git for scripts
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 \
        python3-venv \
        python3-pip \
        bash \
        curl \
        jq \
        git \
        gosu \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Go toolchain for `language: "go"` steps
COPY --from=golang:1.24-bookworm /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

ENV NODE_ENV=production \
    FLOWKIT_DATA_DIR=/data \
    GOCACHE=/data/go-cache \
    PORT=3000 \
    HOST=0.0.0.0

RUN mkdir -p /data && chown -R node:node /data /app

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "src/cli.ts", "dev"]
