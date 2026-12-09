# Builds the Terucon Facade Studio Node.js API server (plus the static studio page it serves).
# Build from the repository root:
#   docker build -f deploy/Dockerfile -t terucon-facade .
FROM node:22-slim

WORKDIR /app/server

# Install production dependencies first to leverage Docker layer caching.
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy server source and the frontend assets served from ../ by server/src/site.js.
COPY server/src ./src
# the building-name sign's fonts (OFL, licences beside them)
COPY server/assets ./assets
COPY server/README.md ./
COPY index.html support.js three.module.js facade3d-v4.js facade3d.js studio-images.json /app/
COPY img /app/img

RUN mkdir -p /app/server/terucon_data && chown -R node:node /app

EXPOSE 8000
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8000/health').then((r)=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

# Do not bake NODE_ENV=production into the image so smoke runs with no keys still boot.
# Pass NODE_ENV=production and secrets via --env-file in production.
CMD ["node", "src/cli.js", "serve", "--host", "0.0.0.0", "--port", "8000"]
