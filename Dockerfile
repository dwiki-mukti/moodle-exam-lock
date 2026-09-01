FROM oven/bun:1.0

WORKDIR /app

COPY . .
RUN bun install

ENV APP_PORT=$APP_PORT
ENV NODE_ENV production
CMD ["bun", "index.tsx"]

EXPOSE $APP_PORT