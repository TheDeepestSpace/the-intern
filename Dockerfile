# CI image (base build and runtime environment)
FROM docker.io/ubuntu:26.04 AS ci
ARG DEBIAN_FRONTEND=noninteractive

# Update and install essential tools
RUN apt update && apt upgrade -y && \
    apt install -y \
    build-essential cmake ninja-build git curl wget ca-certificates zip \
    software-properties-common dumb-init \
    python3-pip unzip sudo && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Create dev sudo user
RUN useradd --create-home --shell /bin/bash dev && \
    usermod --append --groups sudo dev && \
    echo '%sudo ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers

ENTRYPOINT ["/usr/bin/dumb-init", "--"]

# Devcontainer image (adds developer conveniences)
FROM ci AS dev

USER root
ARG DEBIAN_FRONTEND=noninteractive

# Install dev-specific tools
RUN apt update && \
    apt install -y \
    man make zsh vim procps gnupg gnupg2 jq && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Install node
ARG NODE_VERSION=24.15.0
ARG NODE_STANDALONE_NAME=node-v${NODE_VERSION}-linux-x64.tar.xz
ARG NODE_STANDALONE_HASH="472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6  ${NODE_STANDALONE_NAME}"
ARG NODE_STANDALONE_URL=https://nodejs.org/dist/v24.15.0/${NODE_STANDALONE_NAME}
RUN cd /tmp && \
    wget ${NODE_STANDALONE_URL} && \
    echo ${NODE_STANDALONE_HASH} | sha256sum -c && \
    tar -xJf ${NODE_STANDALONE_NAME} -C /usr/local --strip-components=1 --no-same-owner && \
    chmod -R a+rX /usr/local/bin /usr/local/lib/node_modules /usr/local/include /usr/local/share && \
    rm ${NODE_STANDALONE_NAME}

# Pre-install Claude Code CLI globally
RUN npm install -g @anthropic-ai/claude-code

# Pre-install Codex CLI globally (alternative agent backend)
ARG CODEX_VERSION=0.178.0
ARG CODEX_TARBALL_SHA512=0ee1858b3223242bb483d6c07ecb52060643966023d48c5e9439f35900f4cb3469f4064ffd94989dff13728014037ce79a2fa4bac980bea645fa0ba0781d3801
RUN cd /tmp && \
    curl -fsSLO "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}.tgz" && \
    echo "${CODEX_TARBALL_SHA512}  codex-${CODEX_VERSION}.tgz" | sha512sum -c && \
    npm install -g "/tmp/codex-${CODEX_VERSION}.tgz" && \
    rm -f "codex-${CODEX_VERSION}.tgz"

# Pre-install GitHub CLI (gh)
ARG GH_CLI_VERSION=2.63.2
ARG GH_TARBALL_HASH_X64="912fdb1ca29cb005fb746fc5d2b787a289078923a29d0f9ec19a0b00272ded00  gh_${GH_CLI_VERSION}_linux_amd64.tar.gz"
ARG GH_TARBALL_HASH_ARM64="0f31e2a8549c64b5c1679f0b99ce5e0dac7c91da9e86f6246adb8805b0f0b4bb  gh_${GH_CLI_VERSION}_linux_arm64.tar.gz"
RUN ARCH="$(uname -m)"; \
    case "$ARCH" in \
      x86_64) GH_ARCH="amd64"; GH_HASH="${GH_TARBALL_HASH_X64}" ;; \
      aarch64|arm64) GH_ARCH="arm64"; GH_HASH="${GH_TARBALL_HASH_ARM64}" ;; \
      *) echo "Unsupported architecture for gh: $ARCH" >&2; exit 1 ;; \
    esac; \
    GH_DIR="gh_${GH_CLI_VERSION}_linux_${GH_ARCH}"; \
    cd /tmp && \
    wget "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/${GH_DIR}.tar.gz" && \
    echo "${GH_HASH}" | sha256sum -c && \
    tar -xzf "${GH_DIR}.tar.gz" && \
    install -m 0755 "${GH_DIR}/bin/gh" /usr/local/bin/gh && \
    rm -rf "${GH_DIR}.tar.gz" "${GH_DIR}"

# Prepare temp and workspace directories with wide permissions for GHA runner.
# /tmp keeps its sticky bit (1777, not a plain recursive 777) so one user
# cannot replace another user's files there — the agent workflows rely on
# root-created files in /tmp staying root-controlled (issue #421).
RUN mkdir -p /__w /github/workspace /tmp && \
    chmod -R 777 /__w /github 2>/dev/null || true && \
    chmod 1777 /tmp

# Setup oh-my-zsh for dev user
USER dev
ARG DOCKER_OHMYZSH_SCRIPT_NAME=zsh-in-docker.sh
ARG DOCKER_OHMYZSH_SCRIPT_URL=https://github.com/deluan/zsh-in-docker/releases/download/v1.1.3/${DOCKER_OHMYZSH_SCRIPT_NAME}
ARG DOCKER_OHMYZSH_SCRIPT_HASH="ffa8175332ef01b500ace59d03ce7e2f3a7453651e9a37060974bb6536f0706b  ${DOCKER_OHMYZSH_SCRIPT_NAME}"
RUN cd /tmp && \
    wget ${DOCKER_OHMYZSH_SCRIPT_URL} && \
    echo ${DOCKER_OHMYZSH_SCRIPT_HASH} | sha256sum -c && \
    chmod +x ./${DOCKER_OHMYZSH_SCRIPT_NAME} && \
    ./${DOCKER_OHMYZSH_SCRIPT_NAME} -t robbyrussell -p git -p ssh-agent && \
    sudo rm ./${DOCKER_OHMYZSH_SCRIPT_NAME}

USER dev

# Session image: the dev image plus the-intern executable, default
# instructions/config and helper scripts, serving the persistent session
# protocol by default (the-intern/docs/session-protocol.md). Mount a volume at
# /state for persistent memory and backend credentials.
FROM docker.io/golang:1.27.5-bookworm AS the-intern-build
WORKDIR /src
COPY the-intern/ ./
ARG THE_INTERN_VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=${THE_INTERN_VERSION}" -o /out/the-intern .

FROM dev AS session
USER root
# Privilege separation: the container runs as root — the-intern acts as the
# privileged supervisor (holds APP_PRIVATE_KEY, mints scoped installation
# tokens, owns the /state layout) and drops to the `intern` worker for every
# backend process. `intern` is genuinely unprivileged: not in the sudo group
# (the dev image's sudoers grants %sudo NOPASSWD), and the session refuses to
# start if the configured worker ever is.
RUN useradd --create-home --shell /bin/bash intern
COPY --from=the-intern-build /out/the-intern /usr/local/bin/the-intern
COPY instructions/ /opt/the-intern/instructions/
COPY docker/session-config.json /opt/the-intern/session-config.json
COPY docker/session-entrypoint.sh /usr/local/bin/session-entrypoint.sh
RUN chmod 0755 /usr/local/bin/session-entrypoint.sh && \
    chmod -R a+rX /opt/the-intern && \
    mkdir -p /state
ENV THE_INTERN_STATE_DIR=/state
VOLUME ["/state"]
ENTRYPOINT ["/usr/bin/dumb-init", "--", "/usr/local/bin/session-entrypoint.sh"]
