# syntax=docker/dockerfile:1

# The reference Agent image for the gateway's `acp` runtime. sandboxd,
# agent-sandbox's process service, is the entrypoint; the gateway asks it to
# start claude-agent-acp, which runs Claude Code in the Agent's home. Build it
# with no context:
#
#   docker build -t <registry>/claude-agent:<version> - < examples/acp/agent.Dockerfile
#
# No image is published: build your own, and pin what it holds.

# sandboxd from an agent-sandbox release, the one the gateway's copy of its
# process service matches (src/adapters/acp/vendor/UPSTREAM.md).
ARG SANDBOXD_VERSION=v1.0.15
# 0.118.0 is the first release that rewinds a Session (Edit and Retry).
ARG CLAUDE_AGENT_ACP_VERSION=">=0.118.0"

FROM golang:1.27.4-bookworm AS sandboxd
ARG SANDBOXD_VERSION
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOBIN=/out go install -ldflags="-s -w" \
      "sigs.k8s.io/agent-sandbox/packages/sandboxd/cmd/sandboxd@${SANDBOXD_VERSION}"

FROM node:26-bookworm-slim
ARG CLAUDE_AGENT_ACP_VERSION
# claude-agent-acp carries Claude Code through the Claude Agent SDK.
RUN npm install -g "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" \
 && npm cache clean --force
COPY --from=sandboxd /out/sandboxd /usr/local/bin/sandboxd
# The Agent's user, uid 1000; its home is the Agent's volume, which holds its
# files, its Claude Code settings and its stored Sessions.
RUN userdel --remove node \
 && useradd --uid 1000 --create-home --home-dir /home/agent --shell /bin/bash agent
USER agent
WORKDIR /home/agent
# sandboxd refuses to start without its token file, so no Agent runs with its
# process service open.
ENTRYPOINT ["sandboxd", "--listen-host", "0.0.0.0", "--root-dir", "/home/agent", \
            "--auth-token-file", "/var/run/sandboxd/token"]
