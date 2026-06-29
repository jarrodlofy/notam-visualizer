FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY index.html ./
EXPOSE 3001
CMD ["node", "server.js"]
