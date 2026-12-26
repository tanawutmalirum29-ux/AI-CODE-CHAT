FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data LOCAL_WORKSPACE_DIR=/app/data/workspaces
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js ./
COPY src/ ./src/
COPY public ./public
RUN mkdir -p /app/data/workspaces && chown -R node:node /app/data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
