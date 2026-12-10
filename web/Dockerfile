# The page in production (docker-compose.prod.yml, service `web`): built files and the read-only relay.
FROM node:24-alpine AS build
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /web
ENV NODE_ENV=production
# Only node's own modules at run time: nothing to install.
COPY package.json relay.ts static.ts server.ts ./
COPY --from=build /web/dist ./dist
USER node
EXPOSE 5180
CMD ["node", "server.ts"]
