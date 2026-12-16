# 构建上下文为仓库根目录
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile \
      --filter @agent-console/gateway... \
      --filter @agent-console/core-sdk...
RUN pnpm --filter @agent-console/protocol build \
 && pnpm --filter @agent-console/core-sdk build \
 && pnpm --filter @agent-console/gateway build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 8788
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8788/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "packages/gateway/dist/main.js"]
