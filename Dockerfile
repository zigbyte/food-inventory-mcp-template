FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY index.mjs auth-handler.mjs sheets-client.mjs mcp-oauth.mjs ./
USER node
ENV NODE_ENV=production
CMD ["node", "index.mjs"]
