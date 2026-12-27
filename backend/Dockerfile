# Tailscale's official image provides static userspace/SOCKS5 binaries. Copying
# them avoids downloading and executing an unpinned install script at build time.
FROM tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45 AS tailscale

# Pinned Node 24 LTS slim image (multi-arch manifest digest).
FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS node-base
WORKDIR /app

# Compile TypeScript in a separate build stage with dev dependencies available.
FROM node-base AS build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY *.ts ./
RUN npm run build

# Install production dependencies only; tsx and build tooling stay out of runtime.
FROM node-base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node-base AS runtime
ENV NODE_ENV=production
ENV DATABASE_SSL_CA_PATH=/app/certs/prod-ca-2021.crt
ENV DATABASE_SSL_REJECT_UNAUTHORIZED=true

# ca-certificates is required for Tailscale control-plane TLS and HTTPS calls to
# Home Assistant. The runtime files and Tailscale state directories are writable
# only by the unprivileged node user.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/lib/tailscale /var/run/tailscale /app/data \
  && chown -R node:node /var/lib/tailscale /var/run/tailscale /app/data

COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node migrations ./migrations
COPY certs/prod-ca-2021.crt ./certs/prod-ca-2021.crt
COPY --chown=node:node package.json start.sh ./
RUN chmod 0755 /app/start.sh \
  && chmod 0555 /app/certs \
  && chmod 0444 /app/certs/prod-ca-2021.crt

USER node

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# start.sh joins the tailnet in userspace mode, then starts the compiled server.
CMD ["sh", "/app/start.sh"]
