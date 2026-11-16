# The server in one container: gate, storage and git. Data lives in /data (mount a volume there).
FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
RUN bun install --production --frozen-lockfile
COPY packages/core packages/core
COPY packages/server packages/server
ENV WS_DATA_DIR=/data WS_HOST=0.0.0.0 WS_PORT=8740
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
EXPOSE 8740
USER bun
ENTRYPOINT ["bun", "packages/server/src/main.ts"]
CMD ["serve"]
