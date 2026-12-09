FROM node:22-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3717 \
    UV_THREADPOOL_SIZE=4

WORKDIR /app

# Copy package manifests first for better Docker layer caching
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

# Copy application source & web frontend
COPY src ./src
COPY public ./public
COPY docs ./docs

# Run as non-root user for security
USER node

EXPOSE 3717

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3717) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--max-old-space-size=1024", "src/server.js"]
