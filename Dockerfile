# Production image for the API. Build from this directory: docker build -t vyom-api .
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

# pnpm matches the version this repo is installed with.
RUN corepack enable && corepack prepare pnpm@11.9.0 --activate

# .pnpmfile.cjs keeps better-auth's optional dev peers (vitest, drizzle-kit) out of the image.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
RUN pnpm install --prod --frozen-lockfile

COPY src ./src
COPY scripts ./scripts
COPY drizzle ./drizzle

# Secrets arrive as environment variables when the container starts. Nothing secret is copied in.
USER node
EXPOSE 4000

# Exec form, so node is PID 1 and receives SIGTERM directly.
CMD ["node", "src/server.ts"]
