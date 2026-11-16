# The server in one container: gate, storage, git and the web app. Data lives in /data (mount a volume there).
FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN bun install --production --frozen-lockfile
COPY packages/core packages/core
COPY packages/server packages/server
COPY packages/web packages/web
ENV FONTEGO_DATA_DIR=/data FONTEGO_HOST=0.0.0.0 FONTEGO_PORT=8740
# `fontego-server` inside the container, e.g. docker compose exec server fontego-server init you@example.org
RUN printf '#!/bin/sh\nexec bun /app/packages/server/src/main.ts "$@"\n' > /usr/local/bin/fontego-server \
    && chmod 755 /usr/local/bin/fontego-server
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
EXPOSE 8740
USER bun
ENTRYPOINT ["fontego-server"]
CMD ["serve"]
