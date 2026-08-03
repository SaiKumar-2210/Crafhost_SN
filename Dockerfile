# CraftHost Single-Node — all-in-one image
# Contains: Node.js backend + built React frontend + Java 21 (for Minecraft)

# ---- Stage 1: Build frontend ----
FROM node:20-bookworm-slim AS frontend-build
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# ---- Stage 2: Backend production dependencies ----
FROM node:20-bookworm-slim AS backend-deps
WORKDIR /app/backend
COPY backend/package.json ./
RUN npm install --omit=dev

# ---- Stage 3: Runtime (Java 21 + Node 20) ----
FROM eclipse-temurin:21-jre-jammy

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates \
  && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=backend-deps /app/backend/node_modules backend/node_modules
COPY backend/ backend/
COPY --from=frontend-build /build/dist dist/

ENV PORT=8080 \
    DATA_DIR=/app/data \
    MC_XMX=1024M \
    MC_XMS=512M

# 8080 = web panel. 25565-25570 = Minecraft server ports (publish the ones you use).
EXPOSE 8080

CMD ["node", "backend/server.js"]
