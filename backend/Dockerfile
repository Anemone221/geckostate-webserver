# Multi-stage build — each "stage" is a temporary image. Only the last stage
# becomes the final image, so build tools and dev dependencies never ship.
#
# Build context is the REPO ROOT (see docker-compose.yml), so this file can
# reach both frontend/ and backend/. Paths below are relative to the root.
#
# Node 24 matches the Node version used for local development and testing.
# Keep this in step with the Node you develop on.
#
# If `npm ci` fails here with "Missing: <package> from lock file", the lockfile
# was written on Windows and skipped a Linux-only optional dependency. Repair it
# with a Linux npm (only adds the missing entries, upgrades nothing):
#   docker run --rm -v "<path to backend or frontend>:/w" -w /w node:24-alpine \
#     npm install --package-lock-only --ignore-scripts

# ─── Stage 1: build the React frontend ───────────────────────────────────────
FROM node:24-alpine AS frontend-build
WORKDIR /app/frontend

# Copy package files first — Docker caches this layer so `npm ci` only
# re-runs when dependencies actually change, not on every code change
COPY frontend/package*.json ./
RUN npm ci

COPY frontend/ ./
# vite.config.ts writes the build to ../backend/public → /app/backend/public
RUN npm run build

# ─── Stage 2: compile the backend TypeScript ─────────────────────────────────
FROM node:24-alpine AS backend-build
WORKDIR /app

COPY backend/package*.json ./
RUN npm ci

COPY backend/ ./
RUN npm run build

# ─── Stage 3: the runtime image ──────────────────────────────────────────────
FROM node:24-alpine
WORKDIR /app

# Production mode: Express serves the frontend from ./public, and errors are
# logged without stack traces in responses
ENV NODE_ENV=production

# Production dependencies only (no TypeScript, Vitest, etc.)
COPY backend/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Pull in just the build outputs from the earlier stages
COPY --from=backend-build  /app/dist            ./dist
COPY --from=frontend-build /app/backend/public  ./public

EXPOSE 3000

CMD ["node", "dist/server.js"]
