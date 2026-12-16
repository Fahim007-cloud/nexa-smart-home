FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Install Tailscale with the official install script (Debian package repo).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL https://tailscale.com/install.sh | sh

# Install backend dependencies only (tsx is in dependencies, so npm start works).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy backend source. Secrets and local data are excluded by .dockerignore.
COPY . .
RUN mkdir -p /var/lib/tailscale /var/run/tailscale /app/data \
  && chmod +x /app/start.sh

EXPOSE 3001

# start.sh joins the tailnet in userspace mode, then runs `npm start`.
CMD ["sh", "/app/start.sh"]
