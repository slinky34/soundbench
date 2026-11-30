FROM node:22-alpine

# FFmpeg handles MP3/FLAC/OGG/Opus/AAC encoding and decoding of formats browsers can't read.
RUN apk add --no-cache ffmpeg tini \
    && addgroup -S soundbench && adduser -S -G soundbench -h /app soundbench \
    && mkdir -p /data && chown soundbench:soundbench /data

WORKDIR /app
COPY --chown=soundbench:soundbench package.json server.js ./
COPY --chown=soundbench:soundbench public ./public

ENV NODE_ENV=production PORT=1180 DATA_DIR=/data
USER soundbench
VOLUME /data
EXPOSE 1180

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:1180/api/health >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
