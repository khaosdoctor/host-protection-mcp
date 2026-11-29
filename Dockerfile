FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV HOST_PROTECTION_CONFIG=/config/config.yaml
ENTRYPOINT ["node", "/app/src/server.mjs"]
