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

FROM --platform=$BUILDPLATFORM alpine:3.22 AS upstream
RUN apk add --no-cache ca-certificates curl python3
WORKDIR /src
COPY scripts/acquire.py ./scripts/acquire.py
COPY upstream.lock.json ./upstream.lock.json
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
