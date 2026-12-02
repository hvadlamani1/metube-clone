FROM node:22-slim
WORKDIR /app
COPY package.json server.js config.json books.json ./
COPY public ./public
ENV NODE_ENV=production
CMD ["node", "server.js"]
