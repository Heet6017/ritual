# RITUAL on Hugging Face Spaces (Docker SDK). Spaces expect port 7860 and run the container as user 1000.
FROM node:22-slim
ENV NODE_ENV=production PORT=7860 MODEL_DIR=/tmp/models TRUST_PROXY=1 COOKIE_SECURE=1
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
RUN chown -R 1000:1000 /app
USER 1000
EXPOSE 7860
CMD ["node", "server/server.js"]
