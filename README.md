# orca-pi

A small Linux Go host for the published browser build of OrcaSlicer, with one
shared, disk-backed configuration and file workspace. No WebAssembly compilation
or native changes are required.

## Acquire and run

Requirements: Go **1.25+**, Node.js **22+**, Python **3.10+**, and `curl` with Brotli support
(`curl --version` lists `brotli`). Run from this repository:

```sh
python3 scripts/acquire.py --dest artifacts
python3 scripts/acquire_helper.py
# Optional verification without starting a listener; also creates an empty workspace.
go run ./cmd/orca-host -artifacts artifacts -data data -check
go run ./cmd/orca-host -listen 127.0.0.1:8080 -artifacts artifacts -data data
```

Open `http://localhost:8080/` on the server machine. The default
listener is local only. `-lock upstream.lock.json` selects the lock;
`-max-body-bytes 536870912` sets the request limit (default 512 MiB, including
multipart overhead). Config requests are additionally limited to 64 MiB.
`go build -o orca-host ./cmd/orca-host` builds the executable.

For remote devices, put the host behind an **HTTPS** reverse proxy and preserve
all response headers and paths. Plain remote HTTP cannot provide the secure
context required by the runtime. HTTPS or localhost must expose
`crossOriginIsolated === true` and `SharedArrayBuffer`; the browser also needs
WebGL2, OffscreenCanvas, WebAssembly threads, and JavaScript Promise Integration
(JSPI). Isolation alone does not establish browser compatibility. The host overlay
is exercised with Chromium, including native setup, mesh
import, drag-and-drop, project saving and reopening from an independent browser
context. Firefox is exercised through native startup only, without WebGL. This
does not establish compatibility with every browser or profile.

The API is one shared workspace with no authentication or per-user separation.
Keep it private or enforce access control at the HTTPS proxy. Configuration may
include keyring material. Protect and back up the entire `data` directory.

## Docker and Compose

Build and run the complete app locally with Docker (BuildKit enabled):

```sh
docker build -t orca-pi:local .
docker volume create orca-data
docker run -d --name orca-pi --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v orca-data:/data orca-pi:local
```

Open `http://localhost:8080/` on the Docker host. The Go host
listens on `0.0.0.0:8080` inside the container; the example publishes only on the
host's loopback interface. For remote browsers, use an **HTTPS reverse proxy**
that can reach this port and preserves the paths and isolation headers described
above. A proxy in a separate container needs a shared network and an upstream
of `orca:8080` (Compose) rather than its own localhost. Enforce access control at
the proxy when exposing the shared workspace. The image does not provide TLS or
authentication, and plain HTTP to a remote IP is insufficient for the runtime.

The build uses Go **1.25** to compile the host and its embedded frontend overlay.
A separate stage runs the existing acquisition script against `upstream.lock.json`,
downloading and verifying all 3,400 pristine objects. The final Alpine image
contains the host, lock and full artifact installation, without Python, the Go
toolchain or a WebAssembly build. Build-time acquisition needs network access;
container startup only verifies the installed bytes and never downloads them.
Another locked stage acquires the MIT Printer Link helper source. The runtime
includes Node.js, ffmpeg for upstream camera handling, and tini to reap child
processes. Go supervises the private helper; no separate helper port is published.
BuildKit caches the acquisition stage until its inputs change. Local artifacts,
workspace data, Git metadata, `node_modules`, caches and test/build outputs are
excluded from the build context by `.dockerignore`.

The image runs as **UID/GID 10001:10001**. Its persistent workspace is **`/data`**,
with a private 0700 root, 0700 subdirectories and 0600 files. A new named volume
inherits the image directory's ownership. An existing volume or optional bind
mount must already be writable by that UID/GID; startup does not change ownership.
Keep the volume on a local filesystem supporting atomic rename, `fsync` and file
locks. Run only one host against a given workspace. Back up `manifest.json` and
`blobs/` together while the host is stopped; see persistence details below.
Runtime files under `/opt/orca` are separate from user data.

## Container-side Printer Link

The native Device/printer UI uses **`/api/v1/printer-link`** on this server.
Browsers need no local helper. The host overlay chooses `ws:` or `wss:` from the
page's scheme, includes the configured or auto-detected reverse-proxy prefix, and
routes the pinned control UI, native network worker, embedded printer pages and their WebSockets
through that endpoint. The webview worker also selects it after a worker restart.
The WASM, loader and other pristine runtime bytes remain unchanged.

Configure the printer's address in native OrcaSlicer settings, using an address
reachable **from the container**. For Klipper, select the native Octo/Klipper
host type and enter, for example, `192.168.1.50:7125` for Moonraker, or the printer's
HTTP/Mainsail address. Enter credentials/API keys through the native UI as needed;
its durable config and keyring remain in the server workspace. Bambu printers
need LAN-only/Developer Mode and the printer's access code, as upstream requires.
Do not use the browser device's localhost for a remote printer: localhost now
means the server/container.

Go launches `printer-link/run.mjs`, which uses the helper from
[slicers.wasm commit 4a94c2b23d6438591fa5b8c198713fadaed437d4](https://github.com/boolean3d/slicers.wasm/tree/4a94c2b23d6438591fa5b8c198713fadaed437d4/helper).
`scripts/acquire_helper.py` verifies archive SHA-256
`775115abff234c665cfc4aabbf198b2ce02aef9c90f32abbcdf78e6628f8740b` before extraction;
`--archive /path/to/cached.tar.gz` reuses exactly the same pinned archive offline.
The installed helper retains `LICENSE`, `bambu-home/LICENSE`, source comments,
`README.md`, `DRIVERS.md` and an acquisition `SOURCE.txt`. No npm packages or
runtime downloads are needed. Local runs can choose `-node /path/to/node` and
`-printer-link /path/to/printer-link/run.mjs`.

The bridge contract follows upstream helper version **11**:

- One control WebSocket carries native `hello`, `pair`, `allow`, `discover`,
  `search`, `printers`, Bambu `detect`/`connect`/`disconnect`/`send`,
  `verify`/`upload`/`print`, and `camera`/`camera_got` messages. Files and camera
  frames use upstream binary messages. These are upstream operations, not a
  simulated paired/connected response. Connection errors retain upstream events.
- A WebSocket with **`?to=host:port`** carries an unmodified binary TCP stream;
  `binary` subprotocol negotiation is supported. HTTP, printer WebSockets and
  native TLS run inside this stream. Invalid/public targets and DNS results
  outside private, loopback and link-local networks are refused. Control-message
  destinations receive the same local-network validation and DNS pinning.
- Bambu SSDP/MQTT detection and native LAN connections use the real upstream
  helper. Its other ready discovery drivers are Moonraker and PrusaLink; vendor
  stub drivers do not gain support here. Those printers use their native HTTP
  protocols through the tunnel. Upstream cloud account/box relay features are
  deliberately not started by this deployment.
- **`GET /api/v1/printer-link/status`** returns `{"ready":true}` while the helper
  runs. Startup failure prevents host startup. Unexpected helper exit stops the
  host with an error; shutdown closes helper connections and its process group.

Pairing belongs to this shared server workspace. The adapter performs a real
upstream pairing and stores the identity, paired permissions and private bridge
token in **`/data/printer-link.json`** (0600, atomic/fsynced writes). Go injects a
separate process-local credential into its loopback connection; browser tokens
are neither needed nor forwarded. The native one-time control consent remains
in effect for Bambu move/heat/settings messages. Tokens, codes and upstream
pairing diagnostics are not logged. Back up the entire data directory, including
this settings file. Do not copy it into publicly served artifacts.

Administrators may seed this file before startup, or edit it while stopped:

```json
{
  "searchHosts": ["192.168.1.50"],
  "added": [
    {"kind":"moonraker","host":"192.168.1.50","port":7125,"name":"Voron"},
    {"kind":"prusalink","host":"192.168.1.60","port":80,"name":"Prusa"}
  ]
}
```

Preserve generated identity/pairing fields when editing an existing file. `added`
supplies known printer addresses in the helper list; it does not prove a printer
is connected. `searchHosts` narrows default unicast searches; native Search by IP
can still request another local address. `discovery:false` disables passive and
automatic discovery, and `search:false` disables startup/periodic searches;
explicit native searches still work. These settings are read at startup.

Docker bridge networking usually permits outgoing unicast to a LAN printer but
does not carry LAN multicast/broadcast SSDP or mDNS. Prefer explicit IP addresses
when discovery or `.local` names do not work. Routing/firewall rules must allow
the container to reach the printer's HTTP/Moonraker, MQTT/FTPS and camera ports
as applicable. Upstream H2 print-by-link additionally needs the printer to reach
the helper's token-protected ephemeral file shelf inside the container network;
this image publishes no shelf port, so ordinary NAT alone does not provide that
return route. Host networking changes that exposure and is not the Compose
default. No real printer, print job, camera, heating or movement was validated.

Behind a reverse proxy, two things are handled for it. `X-Forwarded-Proto` may
name the WebSocket scheme (`wss`/`ws`, as Traefik writes it for an upgrade): it
counts as `https`/`http` for the origin check. And a proxy may close a socket on
one large message (Home Assistant's panel proxy above 4 MiB): the overlay sends
anything above 256 KiB into a `?to=` tunnel in pieces, which a byte stream
allows. Both failures show in the page as "The printer did not answer". The
control socket's binary messages (Bambu file transfer) are not split.

WebSocket upgrades require an exact same-origin browser `Origin`; missing/null
and cross-origin requests are refused. A proxy must preserve `Host` or overwrite
`X-Forwarded-Host` with the original host, overwrite `X-Forwarded-Proto` with the
external scheme (`https` for TLS), and forward WebSocket upgrades. Follow the
path-prefix forwarding contract below. Never append or trust client-supplied
forwarded-header values.
No CORS access is granted. As with the workspace API, enforce authentication at
the proxy and keep the deployment private: any authorized workspace user can
reach local network services through this bridge. It is not an internet relay.

To replace a locally built container while keeping configuration and uploaded files:

```sh
docker stop orca-pi
docker rm orca-pi
docker build -t orca-pi:local .
docker run -d --name orca-pi --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v orca-data:/data orca-pi:local
```

The app-only `compose.yaml` defaults to **`ghcr.io/scolastico/orca-pi:latest`**
and declares its own persistent named volume (`<compose-project>_orca-data`).
For an explicit local build, override `ORCA_IMAGE`:

```sh
ORCA_IMAGE=orca-pi:local docker compose up -d --build
ORCA_IMAGE=orca-pi:local docker compose up -d --build --force-recreate
docker compose down
```

Recreation and `down` retain the volume. Reuse the same Compose project name when
starting again. `docker compose down -v` explicitly deletes its data volume.

Every push to **`main`** triggers `.github/workflows/image.yaml` to build and
publish **`ghcr.io/scolastico/orca-pi:latest`**, using the GitHub repository's owner
and name converted to lowercase. Published image platforms are **`linux/amd64`**
and **`linux/arm64`** (including a 64-bit Raspberry Pi OS); local `docker build`
defaults to the current Docker platform. The WASM/runtime bytes are identical on
both platforms; browser requirements above still apply to the client device.
The workflow uses the built-in `GITHUB_TOKEN` with only `contents: read` and
`packages: write`, following [GitHub's GHCR publication flow](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images).
No separate registry secret is required. Publication is not performed locally:
the first GitHub-hosted publication awaits pushing this workflow to `main`.

Use the published image with Docker or Compose below. Compose uses this image
by default; `ORCA_IMAGE` can select another image or tag.

```sh
export ORCA_IMAGE=ghcr.io/scolastico/orca-pi:latest
docker pull "$ORCA_IMAGE"
docker volume create orca-data
docker run -d --name orca-pi --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v orca-data:/data "$ORCA_IMAGE"
# Or use the Compose named volume (separate from the docker run volume above):
docker compose pull
docker compose up -d --no-build
# Fetch and apply a later main build, retaining the Compose data volume:
docker compose pull
docker compose up -d --no-build --force-recreate
```

Choose either `docker run` or Compose to avoid competing for port 8080. For a
private GHCR package, authenticate with `docker login ghcr.io` before pulling.

Focused packaging verification, after building the image:

```sh
docker compose config -q
python3 scripts/smoke_container.py orca-pi:local
python3 scripts/smoke_container.py orca-pi:local --path-prefix apps/orca/
```

The smoke check starts the real host in a disposable `--rm` container with a
read-only root and tmpfs at `/data`. It checks API configuration/file writes,
the embedded app shell, pristine WASM/JS/resource hashes and MIME/isolation
headers, then restarts the host process and reads the saved configuration/files.
It awaits actual API readiness and process exit, without timed sleeps. It removes
the container on success or failure, creates no volumes or networks, and uses no
host data mounts or external downloads. Process restart preserves tmpfs only
within that container; deployment persistence across container replacement comes
from the Compose named-volume wiring, validated with `docker compose config`.

## Pristine upstream distribution

The checked-in `upstream.lock.json` pins **3,400 objects**, **266,203,403 decoded
bytes**, with full SHA-256 values, source URLs, published length/hash-prefix
constraints, and research provenance. Acquisition downloads only absent objects;
it verifies both existing and downloaded bytes. A mismatch fails explicitly.
There is no network acquisition during server startup: startup verifies every
locked local object and rejects an incomplete or changed distribution.

Artifacts live in the ignored `artifacts/` directory, separate from Go source and
host-owned overlay files. Keep this directory as the runtime installation/cache; it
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
remain unchanged under `/orca/pristine-wxwebview-sw.js`; a host wrapper imports
them and aliases its old resource label to the pinned distribution.

Known decoded program pins:

| Object | Bytes | SHA-256 |
| --- | ---: | --- |
| `orcaslicer.wasm` | 50,816,414 | `e88203ea7a929e25b5adc8875732c8fdd330dbc7def8387d963f20897ff9e0bc` |
| `orcaslicer.js` | 1,783,851 | `5010f945e4ff4221ef11cc892440411c8ca7238b51b8b7e2349462cf7b537068` |

Upstream replaced two locked objects on 2026-12-16: `orca/wxwebview-sw.js` and
`orca/resources/web/guide/22/22.js`. A fresh download of them no longer matches the
lock, so the image build copies their locked bytes from the last image built before
that change (pinned by digest in the `Dockerfile`), and acquisition verifies them
like every other object. For a local acquisition, copy the two files from that image
(`/opt/orca/artifacts/...`) into `artifacts/` first. Recording a new lock makes these
copies fail verification: remove them from the `Dockerfile` in the same change.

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
artifact hosting with the API and isolation headers. `internal/overlay.New`
provides the host-owned shell and scripts, loading unchanged program, data and
resource objects from the verified artifact handler.

The application opens directly at `/`, without a visible redirect. The versioned
entry `/orca/2.3.2-oto34s4/` remains compatible. Pristine runtime assets stay under
that versioned directory, with shared `/orca/resources/...` and
`/orca/wxwebview-sw.js` routes. `/files.js` aliases pristine installation metadata
for the upstream loader’s root-relative install bookkeeping. Missing paths return errors, with no HTML app fallback.
The host shell, scripts and worker wrapper use `Cache-Control: no-store`;
pristine HTML and the original worker revalidate with `no-cache`.
Versioned non-HTML assets are immutable for one year; shared paths revalidate.
Every response, including errors, has COOP `same-origin`, COEP `require-corp`,
CORP `same-origin`, `Document-Isolation-Policy: isolate-and-require-corp` and
`X-Content-Type-Options: nosniff`. COOP/COEP isolate the app only as a top-level
page; the Document-Isolation-Policy header also isolates it inside an iframe of a
page that is not isolated itself, such as a Home Assistant ingress panel
(Chromium 137+; other browsers need the app as a top-level page). A page that is
not isolated does not download the runtime: inside an iframe (Firefox in an
ingress panel) it shows "Open in a new tab", a link to its own URL, whose tab the
COOP/COEP isolate; as a top-level page it reports the missing isolation. WASM is
`application/wasm`, JavaScript `text/javascript`, and data is
`application/octet-stream`. API responses use `no-store` and live outside the
`/orca/` service-worker scope. Optional upstream printer/network relays are absent.

The page starts the runtime's threads through the host script
`/orca/2.3.2-oto34s4/server-thread.js`, which imports the unchanged
`orcaslicer.js` beside it. Before that import it makes a thread's canvas answer a
repeated `getContext` request with the context it already has. The native window
code repeats that request after every resize, and Firefox builds which contain
the fix of Mozilla bug 2079676 without the one of bug 2082349 (Playwright's
Firefox 159 is one) reject each repeat on a worker with `InvalidStateError:
Cannot update created context to different thread`. That exception unwound
native startup and ended in `RuntimeError: indirect call signature mismatch`.

The entry omits upstream `home-folder-sync.js`, `project-folder.js` and
`boolean3d-folder.js`. The API is the only durable user workspace. A synchronous
`preRun` hook adds a run dependency before fetching the snapshot and every bound
file; native startup stays blocked until all requests succeed. An empty successful
snapshot permits first-use setup. A failed request shows **Retry** and never
falls back to browser state. `localStorage` and `sessionStorage` expose in-memory
Storage-compatible objects; no existing browser user state is read or migrated.

Regular files under `.OrcaSlicer/`, `.config/` and `.local/share/keyrings/` are
snapshotted with bytes, mode and modification time. Symlinks are never traversed.
Temporary `.tmp`/`.lock` files and `.OrcaSlicer/{log,cache,tmp}` are excluded.
Close, rename and metadata changes schedule serialized saves with the exact
acknowledged config ETag. `Module.serverWorkspace.flush()` resolves after all
pending output/config acknowledgements, or rejects while retaining pending data.
A transient error can be retried; a 412 conflict keeps local work pending and
requires preserving it before reloading. A failed tab close cannot guarantee
unsaved work: wait for **Saved on server** before closing.

Native `input[type=file]` requests open **Server files**, honoring `accept`,
`multiple` and cancellation. The browser has breadcrumbs, **Up**, folders, file
selection, **Upload**, **Create folder**, **Download** (files only), **Rename**,
**Move** and confirmed **Delete** actions. **Download** saves the stored bytes
under the file's display name on the browser's device and changes nothing on the
server. **Move** opens a destination folder browser. Nonempty folder
deletions explain that children must be moved or deleted first. Duplicate legacy
display names show their opaque IDs. Errors remain visible; **Refresh** obtains a
new workspace revision after another device changes the listing. Every successful
mutation re-lists the folder. Names and folders never change canonical identity.

The persistent **Files** button beside **Saved on server** opens the same browser
for management, independently of native Import/Open. Its local **Upload** picker
bypasses native-input interception. Management uploads remain on the server and
never trigger native Import. Choose filenames in the staged batch before committing.
**Select multiple** (management only) replaces the row actions with checkboxes for
the files and folders of the current folder; **Select all**, **Move selected** and
confirmed **Delete selected** act on the marked entries. A batch changes one entry
after the other, files before folders when deleting, and looks each entry up again
before its change. The first refusal stops the batch: the error says how many
entries were done, and the folder is listed as it is then. Opening another folder
clears the marks.

Drops retain original File objects synchronously, then open the browser to choose
a destination and edit each filename. **Upload and open** commits the full batch
before the native bridge receives canonical Files. **Cancel** uploads and opens
nothing. Concurrent batches remain FIFO; destination browsers, native setup,
busy state and active imports hold automatic opening. Incompatible committed
batches remain on the server and can be skipped with **Skip automatic open**.
A stalled shortcut handoff can be cancelled and resumed from the status panel.
Selections download canonical bytes without uploading them again. Native Files
use readable display basenames in private `Uploads/.server/<id>/` directories;
the pinned picker's existing `name`/`arrayBuffer()` interface accepts these paths.
Unicode and spaces survive. The immutable `runtimeName` remains an API/legacy
field and supplies the original file type after an extension-changing display
rename; native accept filters use that type too.

Native Save As writes into a flat Downloads directory. The overlay therefore
reserves native stems across canonical files and existing Downloads bindings,
using readable suffixes such as `part (2).3mf` when necessary. This also separates
same-name selections in different folders and legacy root duplicates. Renames
create readable aliases; existing bindings remain valid. A long stem is shortened
only when needed to fit the server's 240-byte display-name limit, including the
restored native extension and collision suffix. Truncation keeps complete UTF-8
characters. Suffix growth (including two-digit counters) may shorten the stem
further; persisted aliases retain their reservations after reload.

Native output formats may replace or append an extension. New output display
names use the same byte budget at upload, preserving the complete type suffix
(including `.gcode.3mf` and `.gcode.gz`) and numeric disambiguators when they fit.
Exact native FS output paths and bindings remain intact, even for older long
paths. Subsequent Save updates the canonical ID bound to that exact path;
equal shortened display names never imply shared identity. Ordinary user uploads
and management renames keep their chosen names and use existing API validation.
No content bytes are shortened or rewritten.

Hydration retains legacy paths and adds readable aliases before native startup.
Only exact bound paths in native `recent_projects` are rebased; unrelated config
values, canonical records, IDs, folders and uploaded/project bytes stay intact.
Historical generated output basenames are recognized through an existing
Downloads binding and an exact known runtime stem with its legacy Uploads binding.
That provenance is followed through repeated prefixes. Unknown prefix-like user
names are retained. New outputs record a readable alias so deliberate prefix-like
names cannot be mistaken for this legacy bug later. Existing object labels inside
opaque project archives are not rewritten. Migration uses conditional config
writes; startup waits for acknowledgement, and a failed write retains pending
state for Retry. Live aliases follow the latest local bytes; older server
acknowledgements cannot revert newer queued edits. Selection revalidates canonical
revisions across content reads and binding acknowledgement before supplying bytes.
Deleting bound files reconciles this tab’s config revision while retaining pending
edits, removes local bound copies, and prevents old native paths from silently
creating replacement files. **Download pending files** explicitly preserves conflicted
output bytes without clearing the conflict; upload them in a fresh tab after reload.
Concurrent device configuration changes remain conflicts.

Native completed Downloads writes/renames are captured before the original
browser-download watcher installs. New outputs use POST; bound paths use PUT with
the exact content ETag, preserving canonical identity. Path bindings are saved in
the shared config and restored before native startup. Output bytes are opaque.
The worker wrapper keeps transient webview credential/session entries in memory;
its immutable runtime cache and the pristine webview implementation remain usable.

### External application mount

Set **`ORCA_PATH_PREFIX=/apps/orca`** for Home Assistant ingress or another
embedding application with its own root APIs. The optional **`-path-prefix`** flag
overrides the environment, including an explicit empty flag. Compose exposes the
environment option with an empty default:

```sh
ORCA_PATH_PREFIX=/apps/orca docker compose up -d
# Direct host (or pass the same environment with docker run -e):
ORCA_PATH_PREFIX=/apps/orca go run ./cmd/orca-host -artifacts artifacts -data data
```

The value is a path, never an origin or full URL. A missing leading slash is
added; one trailing slash is removed (`apps/orca/` becomes `/apps/orca`). Empty
and `/` mean **no explicit override**, retaining automatic detection from the
visible root or versioned entry URL. Segments accept ASCII letters, digits,
`-`, `_`, `.`, and `~`; empty segments, `.`/`..`, repeated slashes, whitespace,
percent encoding, backslashes, URL schemes, colons, query strings, fragments and
other reserved characters fail startup with an error. Nested mounts such as
`/ingress/abc/apps/orca` and `/orca/apps/orca` work. Shell and worker configuration
are JSON serialized and sent with `Cache-Control: no-store`.

Canonical entry URLs for this setting are **`/apps/orca/`** and the compatible
**`/apps/orca/orca/2.3.2-oto34s4/`** (also `index.html`). The old version label
`2.3.2-oto34` remains compatible. A mount root without its trailing slash redirects
to the slash form. Version-directory redirects retain the external prefix and
query; fragments remain browser state. The visible page stays at its entry URL,
including saved `#project=<id>` links. Even a shell reached at a different visible
URL uses the configured mount for host scripts, metadata, runtime files, lazy
resources, workers, workspace API and Printer Link HTTP/WebSocket requests.

Both proxy styles are supported **when the prefix is configured**:

| External request | Stripped upstream request | Preserved upstream request |
| --- | --- | --- |
| `/apps/orca/` | `/` | `/apps/orca/` |
| `/apps/orca/api/v1/config` | `/api/v1/config` | `/apps/orca/api/v1/config` |
| `/apps/orca/orca/wxwebview-sw.js` | `/orca/wxwebview-sw.js` | `/apps/orca/orca/wxwebview-sw.js` |
| `/apps/orca/api/v1/printer-link?to=printer:80` | `/api/v1/printer-link?to=printer:80` | `/apps/orca/api/v1/printer-link?to=printer:80` |

For example, nginx `location /apps/orca/ { proxy_pass http://orca:8080/; }`
strips the mount; `proxy_pass http://orca:8080;` in that location preserves it.
Forward **all** paths under the mount to this host, including `/host/`, `/orca/`
and `/api/` relative to the mount, with WebSocket upgrades and the original
origin/host headers described above. Preserve isolation headers and MIME/cache
headers. HTTPS or localhost remains required. These examples show path mapping;
apply your existing authentication, TLS and WebSocket proxy settings too.

Without an explicit setting, retain the existing **stripped** forwarding style
and open `<prefix>/` or `<prefix>/orca/2.3.2-oto34s4/`. Ordinary root deployment
needs no setting. Mount paths are external routing configuration, not native
filesystem paths or printer settings. API failures appear in startup/workspace
status; the client never retries an embedding application's host-root API.

A successful native project Open or acknowledged Save/Save As sets
`#project=<opaque-file-id>`. Opening that URL in another browser restores the
server’s saved bytes after config hydration and native startup, through native
Open (Ctrl+O). Rename (including extension changes) and Move preserve the URL.
Project identity calls the platform History method directly: embedded browser
location-notification wrappers must not turn a fragment update into navigation.
The native pending-work guard continues to protect real reloads and closes.
An embedded host's separate address field can refresh later; the document URL
already contains the current project fragment.
Superseded or cleared links cancel queued opens and discard an older in-flight file selection
before it reaches native code. Work already handed to native code finishes through
its own busy/modal lifecycle. Unsaved plate edits do **not**
survive a reload; imported models and STL exports do not establish saved project
identity. Native New clears the old identity. A missing/deleted project or content
fetch failure keeps the requested link and shows **Retry project** and **Clear
project link**; another project is never substituted automatically.

The pinned bridge has no structured project lifecycle event. As explicitly
approved, the overlay correlates canonical bound source paths, native titles,
the native `recent_projects` acknowledgement and busy/modal completion for
Open/New, and durable content/config acknowledgements for Save/Save As. Identity waits while a save is pending or failed. The pinned
native Save As writes its chosen Downloads path directly, without a separate
browser filename dialog; the overlay follows that actual path and users can
rename/move the canonical result in **Files**. These seams must be revalidated for
an upstream update. No WASM or loader bytes are modified.

The native bridge is intentionally pinned: it recognizes the program's `Running
app` post-OnInit marker, sends Ctrl+I (Import) or Ctrl+O (project URL restore) through `Module.wxPage.post`, and waits for
source reads plus the native busy/modal lifecycle. It does not call an unexported
open/reload/main function or modify/recompile WASM. Review these seams alongside
any upstream version change. The build emits upstream diagnostics, including a
first-use missing `printer_preview_.png`; the scene remains usable with shipped
Bambu Lab A1 resources. Generic Klipper setup also requests an absent
`printer_preview_my_klipper_01.png`. No fabricated preview/resource substitutes
are served; this profile limitation remains upstream.

## API contract

Virtual home is `/home/web_user`; all API paths below that home are normalized,
relative metadata. Paths are never interpreted as server filesystem locations.
All content stays opaque. File/folder deletion removes metadata and bindings;
content blobs are retained until a separate, future garbage collector exists.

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
  `412`. A binding to a missing/deleted file also returns `412`, even with the
  current config ETag. Paths containing traversal, backslashes, controls, duplicate
  files, or file/directory collisions are rejected.
- `GET /api/v1/files?accept=.stl,.3mf` (without `parentId`): legacy flat list
  of files across all folders, `200 {"files":[metadata...]}`. Extension
  matching is case-insensitive; omit `accept` for all files. Metadata:
  `{"id":"f_<opaque>","parentId":"root","name":"part.stl","runtimeName":"f_<opaque>__part.stl","size":4096,"sha256":"<64 hex>","modifiedAt":"<RFC3339>"}`.
  Display names remain separate. Runtime names are stable, unique per file ID,
  preserve extensions, fit a 255-byte component, and contain no separators or
  control characters. Display names must be a nonempty filename up to 240 bytes,
  with an extension up to 219 bytes. Duplicate display names are allowed by the
  legacy omitted-parent upload mode below.
- `POST /api/v1/files` (without `parentId`): legacy multipart form with repeated
  `files` fields; creates files at root and permits duplicate file display names.
  A name already owned by a root folder is rejected. Returns
  `201 {"files":[metadata...]}` only when the entire batch is durable and listable.
  Empty, malformed, unsafe or oversized batches produce no visible partial batch.
- `GET /api/v1/files/{id}/content`: exact bytes, appropriate content type,
  `Content-Length`, quoted content ETag `"sha256-<hash>"`, and `no-store`.
  `HEAD` returns the same headers without a body.
- `PUT /api/v1/files/{id}/content`: raw `application/octet-stream`, exact prior
  content ETag in `If-Match`. Atomically replaces bytes while keeping ID and
  runtime name, display name and parent. Returns `200` with updated metadata and
  ETag, or `412` on conflict. A conditional PUT targeting a deleted/missing ID also
  returns `412`; clients must preserve pending work and reload, never fall back to
  creating a replacement file automatically.

- `GET|PUT|DELETE /api/v1/drafts/{id}`: the automatic copy of a project that was
  never saved (next section). `id` is `d_` and 32 lowercase hex digits, chosen by
  the browser tab. `PUT` takes raw `application/octet-stream` up to the body limit
  and replaces the draft as a whole (`204`); `GET` returns it (`404` when there is
  none); `DELETE` answers `204` whether or not it existed. A draft is not a
  workspace file: no list or folder view contains it, and no ETag covers it.
  Another id shape is `400`.

Errors have `{"error":{"code":"...","message":"..."}}`. Codes/statuses:
`invalid_path`/400, `not_found`/404, `name_conflict`/409,
`folder_not_empty`/409, `conflict`/412, `too_large`/413,
`storage_error`/500. Unsupported methods return 405 with `Allow`.

### Drafts of unsaved projects

A project that was never saved survives a reload of the page. OrcaSlicer backs
an edited project up by itself, every 10 s into a folder under
`/tmp/orcaslicer_model/`, and asks at start whether to restore a backup it finds
("Previously unsaved items have been detected"). In the browser that folder is
memory and is gone with the page. The overlay (`server-draft.js`) therefore:

- copies that folder to the server as one draft whenever the program has
  finished a new backup of an edited project without server identity (checked
  every 15 s), and puts `#draft=<id>` into the page address;
- on a page load with `#draft=<id>`, puts the folder back where the program's
  own setting (`last_backup_path`) expects it, before the program starts. The
  program then asks its restore question; Yes loads the project, and the same
  draft goes on;
- deletes the draft and removes the link when the project is saved (it then has
  `#project=<id>`, and a reload opens the saved file) or emptied.

Drafts are stored in `drafts/` of the data directory, outside the manifest. The
file browser, the native pickers and the project list never show them. One that
is no longer written is removed 30 days after its last write, when the host
starts. A project that has a server identity is not drafted: edits made after
its last save are lost on a reload, as before.

### Browser folder and file management

Root is the reserved, immutable folder `{"id":"root","parentId":"","name":""}`.
Every other folder has a stable opaque `d_<opaque>` ID, a nonempty `name` and an
explicit `parentId` equal to `root` or another folder ID. Every file has a stable
opaque `f_<opaque>` ID and an explicit `parentId`. IDs are never filesystem paths;
display names and parent relationships never change physical blob paths or
`runtimeName`. Existing `fileBindings` remain usable; the overlay may add readable
native aliases after a display rename. Clients must treat IDs and revisions as opaque.
Empty folders persist. Version-one workspaces upgrade automatically on open;
all existing files remain at root with unchanged IDs, names, bytes and bindings,
including existing duplicate file names. Newer manifests require the newer host.

Read a folder with either route (identical responses):

```http
GET /api/v1/folders/root?accept=.stl,.3mf
GET /api/v1/files?parentId=root&accept=.stl,.3mf
```

Both return `200`, `ETag: "workspace-7"`, and this shape:

```json
{
  "revision": "workspace-7",
  "folder": {"id":"root","parentId":"","name":""},
  "breadcrumbs": [{"id":"root","parentId":"","name":""}],
  "folders": [{"id":"d_<opaque>","parentId":"root","name":"Models"}],
  "files": []
}
```

`folders` and `files` contain **immediate children only**, each sorted by ID.
`files` uses the full file metadata above. `accept` filters only files, using the
existing case-insensitive extension rules; folders and breadcrumbs are never
filtered. `breadcrumbs` runs from root through the current folder, including both.
Missing/empty folder IDs return `404`; an empty `parentId` does not mean root.
The legacy flat GET without `parentId` remains available for native/old callers.

**All management mutations require `If-Match` with the exact quoted workspace
ETag from a folder listing**, including creation and selected-destination uploads.
It is one workspace-wide revision: any file/folder creation, rename, move,
delete or content replacement changes it. A config-only save does not. Missing,
stale, wildcard and weak ETags return `412 conflict`. After each successful
mutation, list again to obtain the current revision; mutation responses do not
supply a new workspace ETag. Config/content ETags cannot substitute for it.

| Request | Body | Success |
| --- | --- | --- |
| `POST /api/v1/folders` | JSON `{"parentId":"root","name":"Models"}` | `201` with the new folder object |
| `PATCH /api/v1/folders/{id}` | JSON `{"parentId":"d_<destination>","name":"Renamed"}` | `200` with the updated folder object |
| `PATCH /api/v1/files/{id}` | JSON `{"parentId":"d_<destination>","name":"renamed.stl"}` | `200` with full updated file metadata |
| `DELETE /api/v1/files/{id}` | None | `204`, empty body |
| `DELETE /api/v1/folders/{id}` | None | `204`, empty body; folder must be empty |
| `POST /api/v1/files?parentId=d_<destination>` | Multipart repeated `files` parts, each with its chosen `filename` | `201 {"files":[metadata...]}` in multipart order |

PATCH provides **both** `parentId` and `name`, allowing rename/move together.
Keep the parent to rename, or the name to move. JSON bodies must be objects with
both nonempty string fields; unknown fields, null/missing fields, and trailing
JSON are rejected. POST upload uses each multipart part's `filename` as the exact
chosen display name; clients can use `form.append('files', file, chosenName)`.
Use `parentId=root` explicitly for browser uploads at root. This selects strict
namespace validation; omitting the parameter selects the legacy duplicate-name
mode. The complete batch is durable and listable before acknowledgement, with
no partial metadata on read, size-limit, validation or conflict failures.

Folder names follow the same UTF-8 filename rules as files: nonempty, at most
240 bytes, extension at most 219 bytes, no `/`, backslash, controls, `.` or `..`.
Names are compared exactly and case-sensitively, with no Unicode normalization.
Explicit-parent uploads, creates and rename/move reject an existing file **or**
folder of the same name within the chosen parent (`409 name_conflict`). Duplicate
names within one explicit-parent batch are also rejected. Existing/legacy file
name duplicates remain individually selectable by ID; show enough ID information
to distinguish them and allow rename/move/delete. A mutation can never overwrite
an existing item. Missing parents/targets return `404`. Invalid names, moving a
folder into itself/its descendants, and renaming/moving/deleting root return
`400 invalid_path`. A folder containing any immediate file/folder returns
`409 folder_not_empty` on delete; no subtree is deleted implicitly.

Rename/move preserves identity, bytes, content ETag, runtime name, modification
time and all native path bindings. A folder move also preserves descendant IDs
and parent relationships. File deletion removes the canonical file and **every**
persisted binding to its ID in one manifest commit, while preserving all other
config data. It advances the config ETag only when persisted bindings are removed.
Deleting an unbound file keeps the config ETag, allowing other tabs to autosave
with their acknowledged revision. A config save referencing a missing/deleted file
returns `412` even with a current ETag, preventing stale unacknowledged bindings
from being restored. GET content after delete returns `404`; a stale conditional
content save returns `412`. Native
clients holding deleted files must preserve pending work before reloading.

Writes serialize at the manifest commit. Upload/content staging holds no workspace
mutex; selected uploads recheck their workspace ETag, destination and namespace
before committing. A competing management/content mutation causes `412` and
leaves no visible partial batch. Concurrent config saves are retained. Content
replacement rechecks the content ETag/existence and uses the latest display
name/parent, preserving a concurrent move; deletion during streaming causes `412`.
A delete racing a config save either removes its committed bindings or rejects
a save containing stale bindings with `412`. All errors leave the last committed
manifest usable on restart;
unreferenced physical blobs may remain after a storage failure.

## Persistence and focused checks

Use a local filesystem that supports atomic rename and `fsync`; one process holds
an exclusive lock for each data directory. Immutable content blobs are written
and fsynced first. A single version-two manifest records configuration, folders and file metadata;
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

Folder/file API validation (no browser/end-to-end suite):

```sh
go test -race ./internal/store ./internal/httpapi
go vet ./internal/store ./internal/httpapi ./cmd/orca-host
go build -o /dev/null ./cmd/orca-host
```

Other focused checks (no full project/end-to-end suite):

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p 'test_*.py'
go test -race ./internal/store ./internal/httpapi ./internal/artifacts
go test -race ./internal/overlay
go vet ./cmd/orca-host ./internal/store ./internal/httpapi ./internal/artifacts ./internal/overlay
go build -o orca-host ./cmd/orca-host
go run ./cmd/orca-host -artifacts artifacts -data data -check
```

Printer Link checks use local protocol fixtures and never send hardware actions:

```sh
python3 scripts/acquire_helper.py
go test -race ./internal/printerlink ./internal/httpapi ./internal/overlay
npm run test:printer-link
node --test tests/printer-link.browser.cjs
node --test tests/printer-link-cold.browser.cjs
ORCA_BASE_PATH=/mounted node --test tests/printer-link.browser.cjs
ORCA_BASE_PATH=/orca/apps/orca ORCA_PATH_PREFIX=/orca/apps/orca ORCA_PROXY_PRESERVE=1 node --test tests/printer-link.browser.cjs
node --test --test-concurrency=1 tests/path-prefix.browser.cjs
docker build -t orca-pi:local .
python3 scripts/smoke_container.py orca-pi:local
python3 scripts/smoke_container.py orca-pi:local --path-prefix apps/orca/
node scripts/smoke_printer_link.cjs orca-pi:local
```

The focused browser check initializes the pristine runtime, asks its native
Printer Link UI for the helper handshake, exchanges bytes through its SOCKFS
network worker, and opens a Moonraker/Mainsail-like webview with HTTP resources,
WebSocket JSON-RPC and a web worker. It verifies a visible 502 when the printer
fixture drops HTTP. The built-image smoke repeats it at root and a stripped
mount, then kills the helper and awaits host/container failure. Under omo, adding
`--forward` also registers, tests and removes a **Printer Link fixture smoke**
forward. Both container scripts use `--rm`, a read-only root and `/data` tmpfs;
their test settings disable automatic network discovery. Helper unit fixtures
cover actual pairing/permission persistence, local Moonraker discovery, binary
TCP, failed Bambu detect/connect, origin/credential/destination rejection and
startup/parent-pipe lifecycle. These checks do not establish real hardware or
TLS/camera/printing compatibility; ws/wss URL selection also has a unit guard.

Tests use local fixtures, synchronous completion and explicit goroutine joins.
They cover restart/v1 migration, persistent empty folders, breadcrumbs, selected
folder batch uploads, rename/move identity and binding preservation, collision and
cycle rejection, atomic deletion/binding cleanup, deterministic staged-write races,
byte fidelity, complete batch visibility,
conditional writes, invalid paths, symlink escapes, body limits, MIME/cache rules,
isolation headers and corrupt/missing artifacts. Live acquisition is a separate
verified operation, not a test network dependency.

Overlay checks require Node.js with built-in `File`/`fetch` (Node 22+), Python,
verified local artifacts and Playwright's Chromium:

```sh
npm ci
npx playwright install chromium
npm run test:overlay
npm run test:startup
npm run test:browser
# Native startup in Playwright's Firefox (needs `npx playwright install firefox`):
npm run test:firefox
# Optional existing compatible Chromium instead of the Playwright download:
CHROMIUM=/absolute/path/to/chrome npm run test:browser
# Exercise the same native flow through a path mount:
ORCA_BASE_PATH=/mounted npm run test:browser
```

These are focused overlay checks, not the full project suite. Browser fixtures
start an isolated Go host on an OS-assigned port, block external requests and
remove their own workspace after shutdown. Early-runtime tests hold API responses
to prove the startup barrier, failure/retry behavior, filesystem snapshots and
picker bytes. Folder-browser checks cover management/native modes, local upload
bypass, chosen destinations/names, cancellation, FIFO, mutation failures, missing
projects and held-acknowledgement Save As identity. The native flow completes the
real wizard, imports an STL, holds a drop upload before acknowledgement, holds the native busy-clear transition, saves
and parses native 3MF meshes, then opens a fresh browser context to verify presets,
project URL restore after rename/move, native Save As/New/Open identity changes,
and further import/save operations. It also exports all objects
through the native File menu and verifies the server-held binary STL. Native
checks cover readable native object names, simultaneous same-name model imports,
sequential same-name project opens, independent canonical writes and a fresh-context
reload/Save. Each native device also runs with the omo Proxy browser's injected
history notifier, checking real beforeunload dialogs, top-frame navigation and
exactly one write for first Save, opened-project Save and Save As while retaining
held-acknowledgement reload and close warnings. Hydration checks preserve legacy
byte aliases and unrelated recent
entries and hold native startup through a failed/retried migration acknowledgement.
Unit regressions cover Unicode, collision suffixes, legacy prefix provenance and
deliberate prefix-like user names. Queue/save unit checks cover
concurrent batches, conditional-write conflicts, failed heads, Retry recovery and
A→B→A output changes while an acknowledgement is held. No assertion relies on a
sleep being long enough. To run individual files, use
`node --test tests/picker.browser.cjs` or `node --test tests/native.browser.cjs`. `node --test tests/embedded.browser.cjs`
starts the app inside a same-origin iframe of a page without isolation headers.
The focused readable-name limit regression is
`node --test tests/native-name-limits.browser.cjs`; it exercises real API output
extension growth, maximum-length native Import/Ctrl+S for a display rename and
cross-folder duplicates, then fresh-device project URL reopen/Save and byte fidelity.
Browser diagnostics are written under ignored `.runtime/`; remove your own
diagnostics after inspection.
