# Existing local images only; source context is a tracked Git archive, never the private workspace.
FROM node:24-slim AS node_tools
FROM postgis/postgis:16-3.4
COPY --from=node_tools /usr/local/bin/node /usr/local/bin/node
COPY --from=node_tools /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && node --version && pg_dump --version
WORKDIR /workspace
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/ ./apps/
COPY packages/ ./packages/
RUN npm ci --workspace @sah/api --include-workspace-root --no-audit --no-fund
LABEL ocp.qa.owner="qa-m1-android-web-01a25dc5-20261211" ocp.qa.source="7ff4c9bb187c514ef131e6b14253b9234816982e"
