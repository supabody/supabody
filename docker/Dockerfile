# syntax=docker/dockerfile:1
# One image for everything: API, MCP endpoint, web app and background jobs.
FROM node:24-slim AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/widgets/package.json packages/widgets/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @supabody/web build && pnpm --filter @supabody/widgets build && pnpm --filter @supabody/server build
# Production dependencies of the server only, without the workspace symlinks.
RUN pnpm --filter @supabody/server deploy --prod --legacy /out

FROM node:24-slim
# The commit the image is built from, shown with the source link (AGPL-3.0, section 13).
ARG GIT_COMMIT=""
ENV NODE_ENV=production PORT=3000 WEB_DIST=/app/web WIDGETS_DIST=/app/widgets GIT_COMMIT=${GIT_COMMIT}
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /repo/apps/server/dist ./dist
COPY --from=build /repo/apps/server/migrations ./migrations
# The exercise library and its pictures, with their own licences (see THIRD_PARTY_NOTICES.md).
COPY --from=build /repo/apps/server/data ./data
COPY --from=build /repo/apps/web/dist ./web
# The in-chat widgets the MCP endpoint serves as ui:// resources.
COPY --from=build /repo/packages/widgets/dist ./widgets
# Sources of the assistant plugins the server hands out at /plugins.
COPY --from=build /repo/plugins/src ./plugins
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
