FROM node:24.11.1-alpine AS build
WORKDIR /workspace
COPY . .
RUN npm ci && npm run build

FROM node:24.11.1-alpine AS runtime
WORKDIR /workspace
ENV NODE_ENV=production PORT=8080
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/server ./server
COPY --from=build --chown=node:node /workspace/web/dist ./web/dist
COPY --from=build --chown=node:node /workspace/package.json ./package.json
USER node
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
