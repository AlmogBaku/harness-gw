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

# The gateway compiled into one executable (scripts/build-binary.mjs), so
# neither the image nor a release archive carries Bun or node_modules.
FROM oven/bun:1.4.3-debian@sha256:923bedb355f7746666659f71e724998159a5c8c54bd1cb1030e1975a0698415b AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts
COPY src ./src
COPY protocol ./protocol
COPY lifecycle ./lifecycle
COPY scripts/build-binary.mjs ./scripts/
RUN bun scripts/build-binary.mjs --outfile /out/harness-gw

# What a release archive holds, written out by `docker buildx build --target
# artifact --output type=local,dest=<dir> .`; the image below is built from
# the same files.
FROM scratch AS artifact
COPY --from=build /out/harness-gw /harness-gw
COPY --from=libtailscale /out/libtailscale.so /libtailscale.so
COPY LICENSE /LICENSE

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# libtailscale is Go, and checks the control server against the system's roots.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# uid 1000, the owner deployments give their mounted secrets.
RUN groupadd --gid 1000 bun \
 && useradd --uid 1000 --gid bun --create-home --shell /bin/sh bun
WORKDIR /app
# On the default library path, so the gateway opens it by name.
COPY --from=artifact /libtailscale.so /usr/local/lib/libtailscale.so
RUN ldconfig
# `harness-gw <command>` on the PATH, for `docker exec <gateway> harness-gw
# tailscale login` and the other commands.
COPY --from=artifact /harness-gw /usr/local/bin/harness-gw
# Deployments' healthchecks run `bun -e "fetch(...)"` in this image, and the
# executable answers as `bun` when BUN_BE_BUN=1.
RUN printf '#!/bin/sh\nBUN_BE_BUN=1 exec /usr/local/bin/harness-gw "$@"\n' > /usr/local/bin/bun \
 && chmod 0755 /usr/local/bin/bun
USER bun
# The listeners' ports come from the configuration, named by
# HARNESS_GW_CONFIG_FILE or found at $XDG_CONFIG_HOME/harness-gw/config.yaml.
ENTRYPOINT ["harness-gw"]
CMD ["serve"]
