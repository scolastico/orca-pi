# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM golang:1.25-alpine AS host
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod ./
COPY cmd/ ./cmd/
COPY internal/ ./internal/
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/orca-host ./cmd/orca-host

# The last image that was built while upstream still served every locked object. Upstream replaced two of
# them on 2026-12-16 (its URLs outside the version directory are mutable), so a fresh download no longer
# matches upstream.lock.json. Their locked bytes are taken from this image instead; acquire.py below reuses
# existing files and verifies every object, these two included, against the lock's full SHA-256.
# A new lock makes these two copies fail that verification: remove them here together with recording it.
FROM --platform=$BUILDPLATFORM ghcr.io/scolastico/orca-pi@sha256:2987a914dff8d701c233c4ba03e543f584e76c3f4efdf4e269aa28a914933bef AS locked

FROM --platform=$BUILDPLATFORM alpine:3.22 AS upstream
RUN apk add --no-cache ca-certificates curl python3
WORKDIR /src
COPY scripts/acquire.py ./scripts/acquire.py
COPY upstream.lock.json ./upstream.lock.json
COPY --from=locked /opt/orca/artifacts/orca/wxwebview-sw.js /artifacts/orca/wxwebview-sw.js
COPY --from=locked /opt/orca/artifacts/orca/resources/web/guide/22/22.js /artifacts/orca/resources/web/guide/22/22.js
RUN python3 scripts/acquire.py --lock upstream.lock.json --dest /artifacts

FROM --platform=$BUILDPLATFORM alpine:3.22 AS printer-link
RUN apk add --no-cache ca-certificates curl python3
WORKDIR /src
COPY scripts/acquire_helper.py ./scripts/acquire_helper.py
RUN python3 scripts/acquire_helper.py --dest /helper

FROM alpine:3.22 AS runtime
RUN apk add --no-cache nodejs ffmpeg tini \
    && addgroup -g 10001 orca \
    && adduser -D -H -u 10001 -G orca orca \
    && mkdir /data \
    && chown 10001:10001 /data \
    && chmod 0700 /data
WORKDIR /opt/orca
COPY --from=host /out/orca-host /usr/local/bin/orca-host
COPY --from=upstream /artifacts/ ./artifacts/
COPY upstream.lock.json ./upstream.lock.json
COPY printer-link/run.mjs ./printer-link/run.mjs
COPY --from=printer-link /helper/ ./printer-link/upstream/
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/sbin/tini", "--", "orca-host"]
CMD ["-listen", "0.0.0.0:8080", "-data", "/data", "-artifacts", "/opt/orca/artifacts", "-lock", "/opt/orca/upstream.lock.json"]
