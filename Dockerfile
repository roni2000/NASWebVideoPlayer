FROM node:24-alpine

RUN apk add --no-cache ffmpeg tini

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js ./
COPY lib ./lib
COPY public ./public

# World-writable so the container also works with a custom PUID/PGID
RUN mkdir -p /cache /videos && chmod 1777 /cache

ENV NODE_ENV=production VIDEO_DIR=/videos CACHE_DIR=/cache PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
