# RedRelay Edge Agent & Blind Regional Relay — Node 22 LTS
# Build context: repository root (`docker build -f redrelay/Dockerfile .`)
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY redrelay/package.json redrelay/package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund || npm install --omit=dev --ignore-scripts --no-audit --no-fund

COPY redrelay/ ./
RUN rm -rf /app/tests

USER node

EXPOSE 8443 9090
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "process.exit(0)"

CMD ["node", "bin/redrelay.js", "relay", "start"]
