# RedRelay Central Hub — Production Image (Node 22 LTS)
# Build context: repository root (`docker build -f central-hub/Dockerfile .`)
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY central-hub/package.json central-hub/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY central-hub/ ./
RUN rm -rf /app/public-v2 /app/console-v2 /app/tests

USER node

EXPOSE 3000
HEALTHCHECK --interval=20s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
