FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server.mjs ./
COPY server ./server
COPY public ./public
RUN mkdir -p /app/.data && chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.mjs"]
