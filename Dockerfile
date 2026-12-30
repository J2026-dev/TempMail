# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci
COPY server ./server
COPY web ./web
COPY docs/assets/theme-tokens.css ./docs/assets/theme-tokens.css
RUN npm run build

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --omit=dev

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runtime
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates postgresql-client-15 tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    SMTP_PORT=2525 \
    WEB_ROOT=/app/web/dist \
    BACKUP_DIR=/app/backups \
    UPLOAD_DIR=/app/uploads
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server ./server
COPY db ./db
COPY --from=build /app/web/dist ./web/dist
# The updater deliberately uses umask 077. Git/tar can therefore supply root-only
# files even though the container runs as UID 10001. Normalize only packaged
# code and static assets; keep them root-owned and not writable by the app.
RUN chmod -R a+rX,go-w /app/server /app/db /app/web /app/package.json \
    && groupadd --system --gid 10001 tempmail \
    && useradd --system --uid 10001 --gid tempmail --home-dir /app --shell /usr/sbin/nologin tempmail \
    && mkdir -p /app/backups /app/uploads \
    && chown -R tempmail:tempmail /app/backups /app/uploads
USER 10001:10001
EXPOSE 3000 2525
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/src/index.js"]
