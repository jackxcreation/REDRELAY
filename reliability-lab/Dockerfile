FROM node:20-bookworm-slim

RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends python3 redis-server ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /repo

# Copy only the packages needed by the isolated Reliability Lab
COPY LICENSE NOTICE ./
COPY compat/ ./compat/
COPY redrelay-sdk/ ./redrelay-sdk/
COPY redrelay-py/ ./redrelay-py/
COPY central-hub/package.json central-hub/package-lock.json ./central-hub/
COPY central-hub/src/ ./central-hub/src/
COPY reliability-lab/package.json ./reliability-lab/

RUN cd /repo/redrelay-sdk && (npm ci --omit=dev || npm install --omit=dev --no-audit --no-fund) \
    && cd /repo/central-hub && (npm ci --omit=dev || npm install --omit=dev --no-audit --no-fund) \
    && cd /repo/reliability-lab && npm install --omit=dev --no-audit --no-fund

COPY reliability-lab/ ./reliability-lab/

RUN mkdir -p /repo/reliability-results && chown -R node:node /repo/reliability-results
USER node

WORKDIR /repo/reliability-lab
ENV NODE_ENV=production
ENV PORT=4050
ENV LAB_RESULTS_DIR=/repo/reliability-results

EXPOSE 4050
HEALTHCHECK --interval=20s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4050)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
