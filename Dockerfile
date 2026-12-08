# The server in one container: gate, storage, git and the web app. Data lives in /data (mount a volume there).
# @fontego/core comes from the fontego-cli repo, passed as a second build context named "fontego-cli":
#   docker build --build-context fontego-cli=../fontego-cli -t fontego-server .
# (compose.build.yaml does it for you.) Inside the image the two sit side by side, as in a checkout.

# The dependencies are plain JavaScript, so they are installed once, on the machine that builds, whatever the image's
# architecture: building for arm64 on x64 emulates only the last stage's apt-get, never Bun.
FROM --platform=$BUILDPLATFORM oven/bun:1.3.14-slim AS deps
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
# A native addon would be built for this machine, not the image's: install those in the last stage instead.
RUN if find /src -path '*/node_modules/*' -name '*.node' | grep .; then \
      echo "error: a dependency has a native addon (above); it can't be installed in the deps stage" >&2; exit 1; \
    fi

FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src/fontego-app
COPY --from=deps /src /src
COPY --from=fontego-cli core /src/fontego-cli/core
COPY server server
COPY web web
# The sample workspaces, which are also the templates that ship with the server (init --template demo).
COPY examples examples
ENV FONTEGO_DATA_DIR=/data FONTEGO_HOST=0.0.0.0 FONTEGO_PORT=8740
# `fontego-server` inside the container, e.g. docker compose exec server fontego-server init you@example.org --workspace notes --template demo.
# Without a terminal, FONTEGO_INIT_ADMIN=you@example.org makes the server do that first run when it starts.
RUN printf '#!/bin/sh\nexec bun /src/fontego-app/server/src/main.ts "$@"\n' > /usr/local/bin/fontego-server \
    && chmod 755 /usr/local/bin/fontego-server
# Only the server's user may enter the data folder, nor the one for backups (compose.yaml mounts a volume there); a new
# volume takes these permissions from the image.
RUN mkdir -p /data /backups && chown bun:bun /data /backups && chmod 700 /data /backups
VOLUME /data
EXPOSE 8740
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=1s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.FONTEGO_PORT || 8740) + '/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["fontego-server"]
CMD ["serve"]
