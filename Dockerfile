FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
# compose.yaml picks the process: the API, the worker or the migration.
CMD ["node", "src/api.js"]
