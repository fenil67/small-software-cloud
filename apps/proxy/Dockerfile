FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293
ENV NODE_ENV=production
WORKDIR /app
COPY dist/src ./dist/src
RUN chmod -R a+rX /app/dist
# Its own uid, never shared with a customer app (many run as "node", uid 1000):
# the app's volume is visible in this container and only file permissions keep us out.
RUN adduser -D -H -u 10001 utirproxy
USER utirproxy
EXPOSE 8787
CMD ["node", "dist/src/index.js"]
