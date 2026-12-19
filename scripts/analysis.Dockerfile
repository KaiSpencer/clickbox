# Build using only the packed CLI as input. The application and credentials
# never enter an image layer.
FROM node:26-bookworm-slim
WORKDIR /opt/clickbox
COPY clickbox-cli-*.tgz ./
RUN npm install --ignore-scripts --no-audit --no-fund ./clickbox-cli-*.tgz
USER node
ENV HOME=/tmp CLICKBOX_SCHEMA=/schema.sql
ENTRYPOINT ["/opt/clickbox/node_modules/.bin/clickbox","check","--offline","/queries"]
