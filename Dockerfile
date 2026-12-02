# MTB Lymphoma App: Bun server serving the React app and /fhir/*.
# Cloud Run sets PORT (8080); Bun.serve listens on it.
FROM oven/bun:1.4-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package.json bun.lock bunfig.toml tsconfig.json ./
RUN bun install --frozen-lockfile --production

COPY src ./src

USER bun
EXPOSE 8080
CMD ["bun", "src/index.ts"]
