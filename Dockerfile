# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# ---- App build (TanStack Start on Bun) ----
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS app-builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS app
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# The base image's `bun` user is uid 1000, the same uid as the Eve image's
# `node` user, so a data volume shared between the two containers needs no
# group juggling.
COPY --from=app-builder --chown=bun:bun /app/package.json /app/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --from=app-builder --chown=bun:bun /app/.output ./.output
COPY --from=app-builder --chown=bun:bun /app/drizzle ./drizzle
COPY --from=app-builder --chown=bun:bun /app/scripts ./scripts
RUN mkdir -p /data && chown bun:bun /data
USER bun
EXPOSE 3000
CMD ["bun", ".output/server/index.mjs"]

# ---- Eve agent runtime (Node 26) ----
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS eve
WORKDIR /app
ENV NODE_ENV=production
ARG TARGETARCH
ARG OSV_SCANNER_VERSION=v2.6.0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl \
  && cd /tmp \
  && curl --connect-timeout 15 --max-time 120 --retry 3 -fsSLO "https://github.com/google/osv-scanner/releases/download/${OSV_SCANNER_VERSION}/osv-scanner_linux_${TARGETARCH}" \
  && curl --connect-timeout 15 --max-time 120 --retry 3 -fsSLO "https://github.com/google/osv-scanner/releases/download/${OSV_SCANNER_VERSION}/osv-scanner_SHA256SUMS" \
  && grep " osv-scanner_linux_${TARGETARCH}$" osv-scanner_SHA256SUMS | sha256sum -c - \
  && install -m 0755 "osv-scanner_linux_${TARGETARCH}" /usr/local/bin/osv-scanner \
  && rm -rf /var/lib/apt/lists/* /tmp/osv-scanner_*
COPY src/lib/agent-execution.ts src/lib/eve-protocol.ts src/lib/findings.ts src/lib/github-app-auth.ts src/lib/scanners.ts src/lib/security-scans.ts ./src/lib/
COPY eve/package.json eve/package-lock.json* ./eve/
WORKDIR /app/eve
RUN npm ci
RUN ln -s /app/eve/node_modules /app/node_modules
COPY eve/agent ./agent
COPY eve/tsconfig.json ./
RUN NODE_ENV=development npx eve build
# The state volume mounted over .eve hides the sandbox templates `eve build`
# prepared, so keep a copy outside it and seed the volume on every start.
RUN cp -a .eve/sandbox-cache/just-bash/templates /app/eve/sandbox-templates
RUN mkdir -p /data && chown -R node:node /data /app/eve/.eve
USER node
EXPOSE 2000
CMD ["sh", "-c", "mkdir -p .eve/sandbox-cache/just-bash/templates && cp -Rn /app/eve/sandbox-templates/. .eve/sandbox-cache/just-bash/templates/ && exec npx eve start --host 0.0.0.0 --port 2000"]
