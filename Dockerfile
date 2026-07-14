FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
RUN apk add --no-cache unzip 7zip innoextract
RUN addgroup -g 1001 patchless \
    && adduser -u 1001 -G patchless -s /sbin/nologin -D patchless \
    && mkdir -p /data/drivers /data/linbo/images /data/hwinfo /data/server-hwinfo \
    && chown -R patchless:patchless /data
WORKDIR /app
COPY --from=builder --chown=patchless:patchless /app/node_modules ./node_modules
COPY --chown=patchless:patchless . .
USER patchless
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:3001/health || exit 1
CMD ["node", "src/index.js"]
