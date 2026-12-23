# Node 22 runs TypeScript directly (type stripping), so there is no build step.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY scripts ./scripts
EXPOSE 3000
USER node
CMD ["node", "src/main.ts"]
