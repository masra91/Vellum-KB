FROM node:24-slim AS build
WORKDIR /srv
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/azure-store/package.json packages/azure-store/
COPY packages/eval/package.json packages/eval/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/web/package.json packages/web/
RUN npm ci --no-audit --no-fund
COPY packages/ ./packages/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /srv
COPY --from=build /srv/node_modules ./node_modules
COPY --from=build /srv/packages/core/package.json ./packages/core/
COPY --from=build /srv/packages/core/dist ./packages/core/dist
COPY --from=build /srv/packages/azure-store/package.json ./packages/azure-store/
COPY --from=build /srv/packages/azure-store/dist ./packages/azure-store/dist
COPY --from=build /srv/packages/mcp-server/package.json ./packages/mcp-server/
COPY --from=build /srv/packages/mcp-server/dist ./packages/mcp-server/dist
# Versions that conflict with a root-level copy are installed inside the workspace.
COPY --from=build /srv/packages/mcp-server/node_modules ./packages/mcp-server/node_modules
COPY --from=build /srv/packages/web/dist ./packages/web/dist
COPY infra/server.mjs infra/maintenance.mjs ./infra/
USER node
EXPOSE 8080
CMD ["node", "infra/server.mjs"]
