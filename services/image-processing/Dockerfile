# Build from repository root: docker build -f services/image-processing/Dockerfile .
# The image installs from the ROOT lockfile (npm ci), the same pattern as the Medusa image, so sharp and its native packages are pinned and audited with everything else.
FROM node:22.23.3-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/medusa/package.json apps/medusa/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/commerce/package.json packages/commerce/package.json
COPY services/image-processing/package.json services/image-processing/package.json
COPY design/reference/package.json design/reference/package.json

FROM manifests AS dependencies
RUN npm ci --omit=dev --workspace=@vynvori/image-processing --include-workspace-root=false --no-audit --no-fund && npm cache clean --force

# Same pinned Node binary and minimal libc runtime as the reviewed Medusa image.
# Keep npm above. The runtime gets the verified Node binary, glibc/C++ libraries and the installed production
# dependencies only; no shell, npm, Yarn, Perl or package manager is copied.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:e792ab3d241a468a4fd7519ddbbebe66b49b5f365771716ea688ad40b6c6f1c2
ENV NODE_ENV=production NODE_VERSION=22.23.3 PORT=8080 M2_CONTAINER=1
WORKDIR /app/services/image-processing
COPY --from=manifests /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies --chown=65532:65532 /app/node_modules /app/node_modules
COPY --chown=65532:65532 services/image-processing/package.json ./
COPY --chown=65532:65532 services/image-processing/src ./src
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["/usr/local/bin/node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["src/server.mjs"]
