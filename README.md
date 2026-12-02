# orca-pi

A small Linux Go host for the published browser build of OrcaSlicer, with one
shared, disk-backed configuration and file workspace. No WebAssembly compilation
or native changes are required.

## Acquire and run

Requirements: Go **1.25+**, Python **3.10+**, and `curl` with Brotli support
(`curl --version` lists `brotli`). Run from this repository:

```sh
python3 scripts/acquire.py --dest artifacts
# Optional verification without starting a listener; also creates an empty workspace.
go run ./cmd/orca-host -artifacts artifacts -data data -check
go run ./cmd/orca-host -listen 127.0.0.1:8080 -artifacts artifacts -data data
```

Open `http://localhost:8080/orca/2.3.2-oto34s4/` on the server machine. The default
listener is local only. `-lock upstream.lock.json` selects the lock;
`-max-body-bytes 536870912` sets the request limit (default 512 MiB, including
multipart overhead). Config requests are additionally limited to 64 MiB.
`go build -o orca-host ./cmd/orca-host` builds the executable.

For remote devices, put the host behind an **HTTPS** reverse proxy and preserve
all response headers and paths. Plain remote HTTP cannot provide the secure
context required by the runtime. HTTPS or localhost must expose
`crossOriginIsolated === true` and `SharedArrayBuffer`; the browser also needs
WebGL2, OffscreenCanvas, WebAssembly threads, and JavaScript Promise Integration
(JSPI). Isolation alone does not establish browser compatibility. The published
build was investigated with Chromium; real browser startup and cross-device
configuration/import/drop integration belong to the subsequent frontend overlay.

The API is one shared workspace with no authentication or per-user separation.
Keep it private or enforce access control at the HTTPS proxy. Configuration may
include keyring material. Protect and back up the entire `data` directory.

## Pristine upstream distribution

The checked-in `upstream.lock.json` pins **3,400 objects**, **266,203,403 decoded
bytes**, with full SHA-256 values, source URLs, published length/hash-prefix
constraints, and research provenance. Acquisition downloads only absent objects;
it verifies both existing and downloaded bytes. A mismatch fails explicitly.
There is no network acquisition during server startup: startup verifies every
locked local object and rejects an incomplete or changed distribution.

Artifacts live in the ignored `artifacts/` directory, separate from Go source and
future overlay files. Keep this directory as the runtime installation/cache; it
is about 266 MB. Acquisition needs network access; tests do not. If interrupted,
rerun the same command to reuse verified files. A partial/corrupt existing object
fails verification; inspect and remove that specific file before reacquiring it.
Do not replace an unavailable object with a guessed or reconstructed file.

Published bodies can be Brotli encoded in transit. `curl --compressed` decodes
them before verification and storage. The host serves these decoded bytes without
`Content-Encoding`. The two lazy jQuery objects have a leading byte: their
published logical sizes exclude `skip`, while SHA prefixes cover the complete
stored body. Acquisition checks **size + skip** and never removes leading bytes.

The acquisition inventory comes from the pinned `files.js` JSON assignment
(`startFiles`, `files`, `fonts`, `top`), entry-shell references, and the shared
service worker. Remote JavaScript is parsed as data, never executed. All shared
`/orca/resources/...` objects are pinned too, despite upstream's mutable URLs.
The original `SOURCE.txt`, `LICENSE.txt`, and `NOTICES.txt` are retained and served
inside the version directory. See those notices for the AGPL-3.0 distribution
and source obligations.

Upstream: <https://slicers.boolean3d.com/orca/2.3.2-oto34s4/>.
Inspected source: boolean3d/slicers.wasm commit
`4a94c2b23d6438591fa5b8c198713fadaed437d4`. This is research provenance, not proof
that GitHub main exactly reproduces the package. `SOURCE.txt` identifies native
OrcaSlicer v2.3.2 commit `c724a3f5`, Muon3D `cdd8195`, wxWidgets `139e4f2`, and
Emscripten 6.0.10; its browser label differs from the published directory label.
The upstream service worker also embeds an older version directory. Its bytes
remain unchanged. Browser startup with that worker is left to overlay integration.

Known decoded program pins:

| Object | Bytes | SHA-256 |
| --- | ---: | --- |
| `orcaslicer.wasm` | 50,816,414 | `e88203ea7a929e25b5adc8875732c8fdd330dbc7def8387d963f20897ff9e0bc` |
| `orcaslicer.js` | 1,783,851 | `5010f945e4ff4221ef11cc892440411c8ca7238b51b8b7e2349462cf7b537068` |

Maintainers can explicitly regenerate the lock with
`python3 scripts/acquire.py --record-lock --dest artifacts`. This still validates
published sizes, hash prefixes, and research pins; it does not permit mismatches.
Review every new full hash and provenance change before committing a new lock.
Unhashed metadata (entry shell and notices) is pinned by its observed full hash
when first recording the lock. A new upstream release requires reviewing the
version and research pins in the acquisition script as well.

## HTTP and frontend integration

Entry: `cmd/orca-host/main.go`. `internal/artifacts.Open(directory, lockPath)`
verifies and serves the pristine layout. `internal/store.Open(directory)` owns
persistence. `internal/httpapi.New(workspace, artifactHandler, maxBodyBytes)` wraps
artifact hosting with the API and isolation headers. The artifact handler is a
separate dependency so the next task can provide a host-owned entry shell that
loads unchanged program/data/resource objects.

The host serves `/orca/2.3.2-oto34s4/`, `/orca/resources/...`, and
`/orca/wxwebview-sw.js`. Missing paths return errors, with no HTML app fallback.
HTML and the service worker use `Cache-Control: no-cache` for revalidation.
Versioned non-HTML assets are immutable for one year; shared paths revalidate.
Every response, including errors, has COOP `same-origin`, COEP `require-corp`,
CORP `same-origin`, and `X-Content-Type-Options: nosniff`. WASM is
`application/wasm`, JavaScript `text/javascript`, and data is
`application/octet-stream`. API responses use `no-store` and live outside the
`/orca/` service-worker scope. Optional upstream printer/network relays are absent.

The entry currently remains the **pristine upstream shell**, including its browser
persistence modules. The frontend task must replace that shell and those modules
with the API overlay. This backend alone does not make upstream browser storage
server-authoritative or complete cross-device behavior.

## API contract

Virtual home is `/home/web_user`; all API paths below that home are normalized,
relative metadata. Paths are never interpreted as server filesystem locations.
All content stays opaque. No deletes or conversion of user file bytes occur.

- `GET /api/v1/config`: `200`, quoted ETag such as `"config-0"`, and
  `{"revision":"config-0","files":[],"storage":{},"fileBindings":{}}` on first use.
  Configuration files contain `path`, `dataBase64`, integer permission `mode`
  (0–511), and integer `mtimeMs`. Accepted roots: `.OrcaSlicer/`, `.config/`, and
  `.local/share/keyrings/`, including presets, backups and keyring state.
- `PUT /api/v1/config`: JSON `{"files":[...],"storage":{...},"fileBindings":{...}}`,
  with `If-Match` containing the exact prior quoted ETag. Atomically replaces the
  whole snapshot; the body must be a JSON object (including `{}`), and omitted
  collections become empty. Non-object bodies such as `null` are rejected.
  `storage` maps strings to
  strings. `fileBindings` maps paths under `Uploads/`, `Downloads/`, `Projects/`,
  `Boolean3d/`, or `Links/` to existing canonical file IDs. Returns `200`, a new
  ETag, and `{"revision":"config-1"}` after persistence. Stale or missing ETag:
  `412`. Paths containing traversal, backslashes, controls, duplicate files, or
  file/directory collisions are rejected.
- `GET /api/v1/files?accept=.stl,.3mf`: `200 {"files":[metadata...]}`. Extension
  matching is case-insensitive; omit `accept` for all files. Metadata:
  `{"id":"f_<opaque>","name":"part.stl","runtimeName":"f_<opaque>__part.stl","size":4096,"sha256":"<64 hex>","modifiedAt":"<RFC3339>"}`.
  Display names remain separate. Runtime names are stable, unique per file ID,
  preserve extensions, fit a 255-byte component, and contain no separators or
  control characters. Display names must be a nonempty filename up to 240 bytes,
  with an extension up to 219 bytes. Duplicate display names are allowed.
- `POST /api/v1/files`: multipart form with repeated `files` fields. Returns
  `201 {"files":[metadata...]}` only when the entire batch is durable and listable.
  Empty, malformed, unsafe or oversized batches produce no visible partial batch.
- `GET /api/v1/files/{id}/content`: exact bytes, appropriate content type,
  `Content-Length`, quoted content ETag `"sha256-<hash>"`, and `no-store`.
  `HEAD` returns the same headers without a body.
- `PUT /api/v1/files/{id}/content`: raw `application/octet-stream`, exact prior
  content ETag in `If-Match`. Atomically replaces bytes while keeping ID and
  runtime name. Returns `200` with updated metadata and ETag, or `412` on conflict.

Errors have `{"error":{"code":"...","message":"..."}}`. Codes/statuses:
`invalid_path`/400, `not_found`/404, `conflict`/412, `too_large`/413,
`storage_error`/500. Unsupported methods return 405 with `Allow`.

## Persistence and focused checks

Use a local filesystem that supports atomic rename and `fsync`; one process holds
an exclusive lock for each data directory. Immutable content blobs are written
and fsynced first. A single manifest records configuration and file metadata;
replacement uses file fsync, atomic rename, and directory fsync before returning
success. Upload bodies stream into private pending files outside the workspace
mutex; readers and other devices remain usable while an upload stalls. Content
replacement rechecks its ETag under the commit lock after staging, and discards
conflicting pending bytes without publishing them. Thus readers see the entire committed change, and restart restores the
same state. Filesystem failures return errors. Unreferenced blobs from an aborted
batch may remain; they are not visible through the API. No automatic garbage
collection is performed. Back up `manifest.json` and `blobs/` together while the
host is stopped. `workspace.lock` is a process lock, not a removable stale-lock
sentinel. Data is private (0700 directories, 0600 files); `os.Root` prevents symlink
escapes below the configured root.

Focused checks (no full project/end-to-end suite):

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p 'test_*.py'
go test -race ./internal/store ./internal/httpapi ./internal/artifacts
go vet ./cmd/orca-host ./internal/store ./internal/httpapi ./internal/artifacts
go build -o orca-host ./cmd/orca-host
go run ./cmd/orca-host -artifacts artifacts -data data -check
```

Tests use local fixtures, synchronous completion and explicit goroutine joins.
They cover restart persistence, byte fidelity, complete batch visibility,
conditional writes, invalid paths, symlink escapes, body limits, MIME/cache rules,
isolation headers and corrupt/missing artifacts. Live acquisition is a separate
verified operation, not a test network dependency.
