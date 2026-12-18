# Nova AI server, with Blender (as a Python module) so Nova 1.0 can test its 3D models.
# Debian "trixie" comes with Python 3.13, the version Blender 5.x's bpy module needs.

# ---- Stage 1: install the app's packages (with compilers, in case one must be built) ----
FROM node:22-trixie-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- Stage 2: the server ----
FROM node:22-trixie-slim

# Python, plus the system libraries Blender links to (no screen or graphics card needed)
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv ca-certificates \
      libgl1 libegl1 libx11-6 libxext6 libxfixes3 libxi6 libxrender1 libxkbcommon0 libxt6 libsm6 libice6 \
    && rm -rf /var/lib/apt/lists/*

# Blender as a Python module. Change BPY_VERSION to use a newer Blender.
ARG BPY_VERSION=5.3.1
RUN python3 -m venv /opt/bpy \
    && /opt/bpy/bin/pip install --no-cache-dir "bpy==${BPY_VERSION}" \
    && /opt/bpy/bin/python -c "import bpy; print('Blender', bpy.app.version_string)"

# The account Nova's test scripts run as: no password, no shell, can't read the app or its data
RUN useradd --system --no-create-home --shell /usr/sbin/nologin nova-sandbox

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Only the server (root) can read the app, the database and saved files
RUN chmod -R go-rwx /app && mkdir -p /var/data && chmod 700 /var/data

ENV NODE_ENV=production \
    NOVA_BLENDER_PYTHON=/opt/bpy/bin/python \
    DATABASE_PATH=/var/data/nova.db \
    PORT=10000
EXPOSE 10000
CMD ["node", "src/server.js"]
