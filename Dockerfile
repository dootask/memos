# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:20-alpine AS deps
WORKDIR /app
COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm install

FROM deps AS build
COPY server ./server
WORKDIR /app/server
RUN npm run build && npm prune --omit=dev

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/server/package.json ./package.json
COPY --from=build /app/server/node_modules ./node_modules

EXPOSE 7070
CMD ["node", "dist/index.js"]
