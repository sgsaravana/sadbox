# syntax=docker/dockerfile:1.7
# sadbox worker base image — Spike B
# Debian trixie: tmux 3.5a (>= 3.4 gives synchronized-output passthrough,
# the flicker fix for Claude Code's TUI).
#
# The guest agent (A-01) is built here and installed in the image, so the
# macOS driver can run it as a daemon and stop shelling out to `container exec`
# for every guest operation. Linux/Intel disks take their own copy (images/disk);
# the copy here is only used by the macOS `container` driver.
FROM golang:1.26-trixie AS agent
WORKDIR /src
COPY agent/go.mod agent/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY agent/*.go ./
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /sadbox-agent .

FROM debian:trixie-slim

# The apt caches are BuildKit cache mounts (A-03): a rebuild after adding a
# tool reuses the downloaded .debs instead of fetching them again. They live in
# the builder's cache, not in this image, so the layer stays the same size.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
      apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git tmux ncurses-term procps unzip ripgrep \
      openssh-client locales sudo less vim jq libatomic1 bash-completion \
 && sed -i 's/# en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen

ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

RUN useradd -m -s /bin/bash agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent

# the guest agent the macOS driver talks to over a published unix socket
COPY --from=agent /sadbox-agent /usr/local/bin/sadbox-agent

USER agent
WORKDIR /home/agent

# Tool versions, set from Settings → Base image (empty = latest at build time;
# the Node.js pin empty means the LTS line). The supervisor passes these as
# build args and includes them in the image's recipe hash.
ARG BUN_VERSION=
ARG CLAUDE_VERSION=
ARG OMP_VERSION=
ARG OPENCODE_VERSION=
ARG NODE_VERSION=
ARG NVM_VERSION=v0.40.8

# Installers hit external endpoints; retry transient TLS/HTTP2/network failures
# instead of failing the whole image build.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Bun (official installer → ~/.bun/bin); a pinned version is "bun-v<version>"
RUN for attempt in 1 2 3 4 5; do \
      if [ -n "$BUN_VERSION" ]; then \
        curl -fsSL --http1.1 --retry 5 --retry-delay 2 --retry-all-errors https://bun.com/install | bash -s "bun-v$BUN_VERSION" && break; \
      else \
        curl -fsSL --http1.1 --retry 5 --retry-delay 2 --retry-all-errors https://bun.com/install | bash && break; \
      fi; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      echo "Bun install failed (attempt $attempt), retrying in $((attempt * 2))s…" >&2; \
      sleep $((attempt * 2)); \
    done
# Claude Code (official native installer → ~/.local/bin)
RUN for attempt in 1 2 3 4 5; do \
      if [ -n "$CLAUDE_VERSION" ]; then \
        curl -fsSL --http1.1 --retry 5 --retry-delay 2 --retry-all-errors https://claude.ai/install.sh | bash -s "$CLAUDE_VERSION" && break; \
      else \
        curl -fsSL --http1.1 --retry 5 --retry-delay 2 --retry-all-errors https://claude.ai/install.sh | bash && break; \
      fi; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      echo "Claude Code install failed (attempt $attempt), retrying in $((attempt * 2))s…" >&2; \
      sleep $((attempt * 2)); \
    done
# omp coding agent (https://omp.sh — README-recommended Bun install)
RUN for attempt in 1 2 3 4 5; do \
      ~/.bun/bin/bun install -g "@oh-my-pi/pi-coding-agent${OMP_VERSION:+@$OMP_VERSION}" && break; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      echo "omp install failed (attempt $attempt), retrying in $((attempt * 2))s…" >&2; \
      sleep $((attempt * 2)); \
    done
# opencode coding agent (https://opencode.ai — documented npm package)
RUN for attempt in 1 2 3 4 5; do \
      ~/.bun/bin/bun install -g "opencode-ai${OPENCODE_VERSION:+@$OPENCODE_VERSION}" && break; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      echo "opencode install failed (attempt $attempt), retrying in $((attempt * 2))s…" >&2; \
      sleep $((attempt * 2)); \
    done

# nvm + the current Node.js LTS (with npm; node needs libatomic1, above). nvm
# is a shell function that bash picks up from ~/.bashrc (the installer adds
# it); ~/.nvm/current links to the default version so node and npm are on PATH
# in every shell, sh -c included.
ENV NVM_DIR=/home/agent/.nvm
RUN for attempt in 1 2 3 4 5; do \
      if curl -fsSL --http1.1 --retry 5 --retry-delay 2 --retry-all-errors "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION:-v0.40.8}/install.sh" | bash \
        && . "$NVM_DIR/nvm.sh" \
        && if [ -n "$NODE_VERSION" ]; then nvm install "$NODE_VERSION" && nvm alias default "$NODE_VERSION"; else nvm install --lts && nvm alias default 'lts/*'; fi \
        && ln -s "$(dirname "$(dirname "$(nvm which default)")")" "$NVM_DIR/current" \
        && "$NVM_DIR/current/bin/node" --version && "$NVM_DIR/current/bin/npm" --version \
        && nvm cache clear; then break; fi; \
      rm -rf "$NVM_DIR"; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      echo "nvm/Node.js install failed (attempt $attempt), retrying in $((attempt * 2))s…" >&2; \
      sleep $((attempt * 2)); \
    done

# login shells: Debian /etc/profile resets PATH and skel ~/.profile only
# re-adds ~/.local/bin — put the full toolchain PATH back for sh -l / ssh
RUN printf 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.nvm/current/bin:$PATH"\n' >> ~/.profile

ENV PATH="/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.nvm/current/bin:$PATH" \
    DISABLE_AUTOUPDATER=1

COPY --chown=agent:agent tmux.conf /home/agent/.tmux.conf

# The settings a disk would otherwise lose (images/disk writes the same file):
# what the guest agent runs commands as, where, and with which environment.
# Keep this in step with the USER/WORKDIR/ENV above.
USER root
RUN mkdir -p /usr/local/lib/sadbox \
 && install -o root -g root -m 0755 /home/agent/.bun/bin/bun /usr/local/lib/sadbox/bun
RUN mkdir -p /etc/sadbox && printf '%s\n' \
      '{"User":"agent","WorkingDir":"/home/agent","Env":["PATH=/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.nvm/current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin","LANG=en_US.UTF-8","LC_ALL=en_US.UTF-8","NVM_DIR=/home/agent/.nvm","DISABLE_AUTOUPDATER=1"]}' \
      > /etc/sadbox/image.json \
 && chmod 0644 /etc/sadbox/image.json
USER agent

CMD ["sleep", "infinity"]
