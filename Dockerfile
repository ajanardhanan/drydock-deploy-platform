FROM node:24-slim

WORKDIR /app
COPY package.json ./
COPY packages ./packages
COPY infra ./infra

ENV PORT=8080
EXPOSE 8080

CMD ["node", "./packages/control-plane/src/server.ts"]
