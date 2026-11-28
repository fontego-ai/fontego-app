# The server in one container: gate, storage, git and the web app. Data lives in /data (mount a volume there).
# @fontego/core comes from the fontego-cli repo, passed as a second build context named "fontego-cli":
#   docker build --build-context fontego-cli=../fontego-cli -t fontego-server .
# (compose.yaml does it for you.) Inside the image the two sit side by side, as in a checkout.
FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src/fontego-app
# core's own dependencies (zod) resolve from where its files are, in fontego-cli, so they are installed there first.
COPY --from=fontego-cli package.json bun.lock /src/fontego-cli/
COPY --from=fontego-cli core/package.json /src/fontego-cli/core/
COPY --from=fontego-cli cli/package.json /src/fontego-cli/cli/
RUN cd /src/fontego-cli && bun install --production --frozen-lockfile
RUN ln -s ../fontego-cli/core core
COPY package.json bun.lock ./
COPY server/package.json server/
COPY web/package.json web/
RUN bun install --production --frozen-lockfile
COPY --from=fontego-cli core /src/fontego-cli/core
COPY server server
COPY web web
ENV FONTEGO_DATA_DIR=/data FONTEGO_HOST=0.0.0.0 FONTEGO_PORT=8740
# `fontego-server` inside the container, e.g. docker compose exec server fontego-server init you@example.org
RUN printf '#!/bin/sh\nexec bun /src/fontego-app/server/src/main.ts "$@"\n' > /usr/local/bin/fontego-server \
    && chmod 755 /usr/local/bin/fontego-server
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
EXPOSE 8740
USER bun
ENTRYPOINT ["fontego-server"]
CMD ["serve"]
