FROM node:24.15.0-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.ts ./
COPY server ./server

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

ENV NODE_ENV=production \
    PORT=3000 \
    TRUST_PROXY=1 \
    KHUU_DATA_DIR=/app/data \
    VAPID_KEYS_PATH=/app/data/.vapid-keys.json

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.ts"]
