# A stand-in for the image Glama builds for Fontego's listing (install.sh has its settings), to try them here first:
#
#   docker build -f scripts/glama/Dockerfile -t fontego-glama .
#   docker run --rm -p 8080:8080 fontego-glama      # the MCP at http://localhost:8080/mcp, as Glama sees it
#
# Like Glama's: Debian trixie with Node and git, its mcp-proxy in front, this repository in /app, the build steps and
# the command. Glama clones the repository; this copies the working tree (Dockerfile.dockerignore says what not).
FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global --no-fund --no-audit mcp-proxy@6.4.3
ENV GLAMA_VERSION=1.0.0
WORKDIR /app
COPY . /app
RUN bash scripts/glama/install.sh
CMD ["mcp-proxy", "--", "bash", "scripts/glama/start.sh"]
