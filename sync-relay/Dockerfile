ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
COPY --chown=node:node dist/sync-relay/sync-relay.cjs ./sync-relay.cjs
USER node
ENV SYNC_RELAY_HOST=0.0.0.0 SYNC_RELAY_PORT=5082
CMD ["node", "sync-relay.cjs"]
