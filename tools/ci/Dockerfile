# The Woodpecker CI image: Bun, Node, Elixir/OTP, OpenSSL and Playwright's
# Chromium. Node is here because Prettier and Playwright run on it, as on
# GitHub's runners, and npm checks the packed packages. OpenSSL signs the
# Elixir release rehearsal's throwaway Hex registry.
#
#   docker build -t odgn-ecs-ci:2026-12-14 tools/ci
#
# Bump the tag in .woodpecker/*.yaml when this changes. Keep Bun and
# Playwright in step with bun.lock, and Elixir/OTP with the Mix projects.
FROM oven/bun:1.4.5 AS bun
FROM node:24-bookworm-slim AS node
FROM elixir:1.20-otp-28

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git openssl unzip \
    && rm -rf /var/lib/apt/lists/*

RUN mix local.hex --force && mix local.rebar --force

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN bunx playwright@1.64.1 install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.bun/install/cache
