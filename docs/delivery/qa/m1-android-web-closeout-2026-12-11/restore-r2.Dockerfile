# Rebuild the damaged local COPY layer; both base images are pinned to the inspected existing digests.
FROM node:24-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e AS node_tools
FROM postgis/postgis:16-3.4@sha256:44126d872ac91993766c341e369c539e8196614321765d36a6f1bab0419a5fa5
COPY --from=node_tools /usr/local/bin/node /usr/local/bin/node
COPY --from=node_tools /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN test "$(stat -c%s /usr/local/bin/node)" = 126458664 && echo '89af8424dd53e560b1933f87ba650d8bf57c83ca5a04600eefb31f416aabbae7  /usr/local/bin/node' | sha256sum -c - && ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && node --version && pg_dump --version
WORKDIR /workspace
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/ ./apps/
COPY packages/ ./packages/
RUN npm ci --workspace @sah/api --include-workspace-root --no-audit --no-fund
LABEL ocp.qa.owner="qa-m1-android-web-01a25dc5-20261211" ocp.qa.source="7ff4c9bb187c514ef131e6b14253b9234816982e"
