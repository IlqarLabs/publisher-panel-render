FROM node:22-slim

# ffmpeg: server-side transcoding of oversize files (video/audio/photo)
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY public ./public
RUN npm run build && npm prune --omit=dev

# Render free tier has NO persistent disk: DATA_DIR is deliberately NOT set
# here, so the server defaults to ./data inside the app dir (writable
# ephemeral container filesystem). The DB and uploaded files live there and
# are LOST on every redeploy/restart — see README. A paid Render plan with a
# persistent disk mounted at /data would need ENV DATA_DIR=/data.
ENV NODE_ENV=production

EXPOSE 3000
CMD ["node", "dist/server.js"]
