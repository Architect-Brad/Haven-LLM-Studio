# ── Stage 1: Build llama.cpp + native N-API addon ──
FROM node:22-bookworm AS native-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake build-essential git python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY native/ native/
COPY package.json package.workspaces.json ./

# node-gyp / node-addon-api are dev dependencies needed to build the addon.
RUN npm install --ignore-scripts --no-audit --no-fund

RUN git submodule update --init --recursive --depth 1 2>/dev/null || true

# The node-gyp binding links against libs produced in native/build-cmake.
RUN cmake -B native/build-cmake \
    -DCMAKE_BUILD_TYPE=Release \
    -DHAVEN_CUDA_SUPPORT=OFF \
    -DHAVEN_METAL_SUPPORT=OFF \
    native \
    && cmake --build native/build-cmake --config Release -j$(nproc) \
    && cd native && npx node-gyp rebuild

# ── Stage 2: Build TypeScript server ──
FROM node:22-bookworm AS ts-builder

WORKDIR /build
COPY package.json tsconfig.json tsconfig.server.json ./
COPY src/server/ src/server/
COPY docs/ docs/

RUN npm install --ignore-scripts --no-audit --no-fund \
    && npx tsc -p tsconfig.server.json

# ── Stage 3: Production image ──
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -r haven && useradd -r -g haven -m -d /home/haven haven

WORKDIR /app

COPY --from=native-builder /build/native/build/Release/haven_core.node native/build/Release/
COPY --from=native-builder /build/native/build-cmake native/build-cmake
COPY --from=ts-builder /build/dist dist/
COPY --from=ts-builder /build/node_modules node_modules/
COPY --from=ts-builder /build/docs docs/
COPY package.json ./

ENV NODE_ENV=production
ENV HAVEN_PORT=1234
ENV HAVEN_HOST=0.0.0.0
ENV HAVEN_MODELS_DIR=/home/haven/.haven/models
ENV LD_LIBRARY_PATH=/app/native/build-cmake

RUN mkdir -p /home/haven/.haven/models && chown -R haven:haven /home/haven/.haven

USER haven

EXPOSE 1234

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -sf http://localhost:1234/health || exit 1

CMD ["node", "dist/server/index.js"]
