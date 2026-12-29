# Tebby for your own server. See docs/DOCKER.md.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ARG TARGETARCH
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY vendor ./vendor
COPY migrations ./migrations
COPY scripts/build-server.mjs ./scripts/
RUN npm run build:server
# Everything is bundled except the SQLite driver, which is native code. Install
# the one for the target, so building for ARM needs no emulation.
RUN mkdir /driver && cp package.json package-lock.json /driver/ && cd /driver && \
    npm ci --ignore-scripts --omit=dev --prefer-offline --no-audit --no-fund \
      --os=linux --libc=glibc --cpu="$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" && \
    mkdir -p /out/node_modules/@libsql /out/node_modules/@neon-rs /out/data && \
    cp -r node_modules/libsql node_modules/detect-libc /out/node_modules/ && \
    cp -r node_modules/@neon-rs/load /out/node_modules/@neon-rs/ && \
    cp -r node_modules/@libsql/linux-*-gnu /out/node_modules/@libsql/ && \
    cp -r /build/dist-server /build/migrations /out/

FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
ARG VERSION=dev
ARG VCS_REF=unknown
LABEL org.opencontainers.image.title="akunkeuangan-finance-agent" \
    org.opencontainers.image.description="Tebby, asisten keuangan iFintrack" \
    org.opencontainers.image.version="$VERSION" \
    org.opencontainers.image.revision="$VCS_REF" \
    org.opencontainers.image.source="https://github.com/rafaelvitoadrian/akunkeuangan-finance-agent"
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/migrations ./migrations
COPY --from=build /out/dist-server ./dist-server
COPY --from=build --chown=65532:65532 /out/data ./data
ENV NODE_ENV=production \
    MASTRA_TELEMETRY_DISABLED=true \
    AGENT_BIND=0.0.0.0 \
    AGENT_PORT=4111
USER 65532:65532
VOLUME /app/data
EXPOSE 4111
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 \
    CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:' + (process.env.AGENT_PORT || 4111) + '/healthz', { signal: AbortSignal.timeout(5000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist-server/server.mjs"]
