FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json book.js write-queue.js metrics.js server.js burst.js ./
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data PORT=8080
EXPOSE 8080
CMD ["node","server.js"]
