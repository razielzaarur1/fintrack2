# syntax=docker/dockerfile:1.7-labs
# One Dockerfile, one target per service:  docker build --target api|member|memberweb|worker|scraper|bot|mcp|watchdog|linkreader|linkfilter|web|keygen|dbinit|backup .

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS deps
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1 npm_config_puppeteer_skip_download=true
COPY package.json package-lock.json .npmrc ./
COPY --parents packages/*/package.json apps/*/package.json ./
RUN npm ci --omit=dev --no-audit --no-fund
# Data dirs owned by the service users: a fresh named volume copies this ownership (no EACCES at runtime).
RUN mkdir -p /datadirs/uploads /datadirs/profiles && chown 10001:10001 /datadirs/uploads && chown 10002:10002 /datadirs/profiles && chmod 700 /datadirs/*

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS webbuild
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1 npm_config_puppeteer_skip_download=true
COPY package.json package-lock.json .npmrc ./
COPY --parents packages/*/package.json apps/*/package.json ./
RUN npm ci --no-audit --no-fund
COPY apps/web ./apps/web
RUN cd apps/web && npx vite build && npx vite build --mode tma && mv dist-tma/tma.html dist-tma/index.html \
 && npx vite build --mode member && mv dist-member/member.html dist-member/index.html

FROM scratch AS source
COPY package.json /app/package.json
COPY packages /app/packages
COPY apps/api /app/apps/api
COPY apps/worker /app/apps/worker
COPY apps/bot /app/apps/bot
COPY apps/mcp /app/apps/mcp
COPY apps/watchdog /app/apps/watchdog
COPY apps/linkreader /app/apps/linkreader
COPY scripts/import-legacy.ts /app/scripts/import-legacy.ts
COPY scripts/reset-telegram.ts /app/scripts/reset-telegram.ts

# ── api (distroless: no shell, no package manager) ───────────────────────────
FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS api
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/packages ./packages
COPY --from=source /app/apps/api ./apps/api
COPY --from=source /app/scripts ./scripts
COPY --from=webbuild /app/apps/web/dist-tma ./tma-static
ENV NODE_ENV=production TMA_STATIC_DIR=/app/tma-static UPLOADS_DIR=/data/uploads
COPY --from=deps --chown=10001:10001 /datadirs/uploads /data/uploads
USER 10001:10001
CMD ["apps/api/src/main.ts"]

# ── the additional user's site, API side (same code base, its own closed list of routes) ──
FROM gcr.io/distroless/nodejs22-debian13@sha256:18cfb30cddc42315df630272b093422e18cc692168fc5c0d46b201a1735c250b AS member
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/packages ./packages
COPY --from=source /app/apps/api ./apps/api
ENV NODE_ENV=production UPLOADS_DIR=/data/uploads
COPY --from=deps --chown=10001:10001 /datadirs/uploads /data/uploads
USER 10001:10001
CMD ["apps/api/src/member/main.ts"]

# ── worker: the database, the keys and the bank logins. No browser and no way out (distroless) ─────────
FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS worker
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/packages ./packages
COPY --from=source /app/apps/worker ./apps/worker
ENV NODE_ENV=production
USER 10002:10002
CMD ["apps/worker/src/main.ts"]

# ── scraper sandbox: Chromium and the scraper library; no database, no keys (one login's details per scrape) ──
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS scraper
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/* && groupadd -g 10002 worker && useradd -u 10002 -g 10002 -m -s /usr/sbin/nologin worker
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/apps/worker ./apps/worker
ENV NODE_ENV=production CHROMIUM_PATH=/usr/bin/chromium PROFILE_DIR=/data/profiles
COPY --from=deps --chown=10002:10002 /datadirs/profiles /data/profiles
USER 10002:10002
CMD ["node", "apps/worker/src/sandbox-main.ts"]

FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS bot
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/packages ./packages
COPY --from=source /app/apps/bot ./apps/bot
ENV NODE_ENV=production
USER 10003:10003
CMD ["apps/bot/src/main.ts"]

FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS mcp
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/apps/mcp ./apps/mcp
ENV NODE_ENV=production
USER 10004:10004
CMD ["apps/mcp/src/main.ts"]

FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS watchdog
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/packages ./packages
COPY --from=source /app/apps/watchdog ./apps/watchdog
USER 10005:10005
CMD ["apps/watchdog/src/main.ts"]

# ── receipt links: a browser with no database, keys or volumes ─────────────────
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS linkreader
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/* && groupadd -g 10006 reader && useradd -u 10006 -g 10006 -m -s /usr/sbin/nologin reader
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=source /app/package.json ./
COPY --from=source /app/apps/linkreader ./apps/linkreader
ENV NODE_ENV=production CHROMIUM_PATH=/usr/bin/chromium
USER 10006:10006
CMD ["node", "apps/linkreader/src/render-main.ts"]

# ── the link reader's only way out: HTTPS to public addresses ──────────────────
FROM gcr.io/distroless/nodejs22-debian12@sha256:8a3e96fe3345b5d83ecec2066e7c498139a02a6d1214e4f6c39f9ce359f3f5bc AS linkfilter
WORKDIR /app
COPY --from=source /app/package.json ./
COPY --from=source /app/apps/linkreader/src/filter.ts /app/apps/linkreader/src/filter-main.ts ./apps/linkreader/src/
USER 10007:10007
CMD ["apps/linkreader/src/filter-main.ts"]

# ── web (static site + reverse proxy) ───────────────────────────────────────
FROM nginxinc/nginx-unprivileged:1.27-alpine@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0 AS web
USER root
RUN apk add --no-cache openssl
COPY infra/nginx/nginx.conf /etc/nginx/nginx.conf
COPY infra/nginx/fintrack-main.conf /etc/nginx/fintrack-main.conf
COPY --chmod=755 infra/nginx/entrypoint.sh /entrypoint.sh
COPY --from=webbuild /app/apps/web/dist /usr/share/nginx/html
RUN mkdir -p /etc/nginx/tls && chown -R 101:101 /etc/nginx/tls
USER 101
ENTRYPOINT ["/entrypoint.sh"]

# ── the additional user's site: static files, and the way to its API ────────────
FROM nginx:1.30-alpine@sha256:f0727776f9401cbf050049551a438f4a5343b007220b14c9432af54a0bb9a849 AS memberweb
COPY infra/nginx/member.conf /etc/nginx/nginx.conf
COPY infra/nginx/member-headers.conf /etc/nginx/member-headers.conf
COPY --from=webbuild /app/apps/web/dist-member /usr/share/nginx/html
USER 101
ENTRYPOINT ["nginx", "-g", "daemon off;"]

FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS keygen
RUN apk add --no-cache openssl
COPY --chmod=755 infra/keys/keygen.sh /keygen.sh
ENTRYPOINT ["/keygen.sh"]

FROM postgres:16-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139 AS dbinit
COPY --chmod=755 infra/dbinit/dbinit.sh /dbinit.sh
USER 70
ENTRYPOINT ["/dbinit.sh"]

FROM postgres:16-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139 AS backup
RUN apk add --no-cache openssl
COPY --chmod=755 infra/backup/backup.sh /backup.sh
ENTRYPOINT ["/backup.sh"]
