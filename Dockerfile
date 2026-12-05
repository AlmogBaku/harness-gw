# syntax=docker/dockerfile:1

# libtailscale, the embedded Tailscale node a listener's tailnet path runs on,
# built for the image's own architecture from one pinned commit: the library
# states no support level, so the gateway moves to a new one only on purpose.
FROM golang:1.27.4-bookworm AS libtailscale
ARG LIBTAILSCALE_COMMIT=da5e102031f151a30e3534766ac23a903cc6f79d
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/tailscale/libtailscale.git \
 && git fetch -q --depth 1 origin "${LIBTAILSCALE_COMMIT}" \
 && git checkout -q FETCH_HEAD
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=1 go build -buildmode=c-shared -ldflags="-s -w" \
      -o /out/libtailscale.so .

FROM oven/bun:1.4.3-debian@sha256:923bedb355f7746666659f71e724998159a5c8c54bd1cb1030e1975a0698415b
WORKDIR /app
# On the default library path, so the gateway opens it by name.
COPY --from=libtailscale /out/libtailscale.so /usr/local/lib/libtailscale.so
RUN ldconfig
# `harness-gw <command>` on the PATH, for `docker exec <gateway> harness-gw
# tailscale login` and the other commands.
RUN printf '#!/bin/sh\nexec bun run /app/src/cli.ts "$@"\n' > /usr/local/bin/harness-gw \
 && chmod 0755 /usr/local/bin/harness-gw
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun protocol ./protocol
COPY --chown=bun:bun lifecycle ./lifecycle
USER bun
# The listeners' ports come from the configuration, named by
# HARNESS_GW_CONFIG_FILE or found at $XDG_CONFIG_HOME/harness-gw/config.yaml.
ENTRYPOINT ["bun", "run", "src/cli.ts"]
CMD ["serve"]
