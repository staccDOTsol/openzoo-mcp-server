FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js server.js ./
COPY lib ./lib
EXPOSE 8080
CMD ["node", "index.js"]
