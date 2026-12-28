FROM node:22-alpine
WORKDIR /app
# Boundry knowledge reads repository content from git (ingestion and excerpts); the base image has no git. Repository
# mirrors are mounted read-only from the host and may be owned by another uid, so git must accept them (safe.directory).
RUN apk add --no-cache git && git config --system --add safe.directory '*'
ENV NODE_ENV=production BOUNDRY_INTEL_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY schema ./schema
COPY scripts ./scripts
# Runs as root because the data volume is mounted root-owned (docs/deployment.md §10); the host is the isolation boundary.
EXPOSE 8080
CMD ["node", "src/main.mjs"]
